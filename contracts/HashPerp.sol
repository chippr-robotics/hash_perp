// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Hashprice} from "./libraries/Hashprice.sol";

/// @title HashPerp
/// @notice A cash-settled, non-expiring swap on the ETC hashprice index, collateralised and settled
///         in the chain's native coin. One immutable contract: no owner, no upgrade path, no oracle.
///
/// @dev Mechanism (see docs/mechanism.md for the derivations):
///
///  Index. `index = 86400 * unitHashrate * blockReward(height) / emaDifficulty`, in wei per unit of
///  hashrate per day. `blockReward` is the ECIP-1017 schedule. `emaDifficulty` is a block-weighted
///  moving average of the DIFFICULTY opcode, sampled whenever the contract is touched.
///
///  Counterparty. There is no pool and no order book. Longs and shorts face each other through two
///  side pots. Only the matched amount `min(longOI, shortOI)` carries exposure; the heavier side is
///  scaled down pro rata. Every index move is therefore a transfer from one pot to the other and
///  the contract cannot owe more than it holds.
///
///  Funding. The synthetic mark is `index * (1 + premiumScale * skew)`, `skew = (L - S) / (L + S)`.
///  The heavier side pays `rate * effectiveSize * index` per funding interval and the lighter side
///  receives it: like profit and loss, funding accrues on the matched size only, so nobody pays
///  for exposure they do not have. Skew is what prices scarce counterparties and predictable index
///  moves such as an era boundary.
///
///  Solvency. A pot can never go negative: a transfer out of a pot is capped at the pot, and a
///  position leaving a side is paid at most what the side holds. A position that leaves with
///  negative equity, or that is paid less than its equity, has the difference spread over the
///  positions that remain on its own side. Each side mutualises its own losses.
contract HashPerp is ReentrancyGuard {
    using SafeCast for uint256;

    // The strict equalities in this contract compare block numbers, open interest and computed
    // amounts with zero or with each other. None of them reads a balance an outsider can nudge.
    // slither-disable-start incorrect-equality

    // ---------------------------------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------------------------------

    /// @notice Deployment parameters. All ratios are 18-decimal fixed point (1e18 = 100%).
    struct Params {
        /// ECIP-1017 era length in blocks: 5,000,000 on ETC, 2,000,000 on Mordor.
        uint256 eraLength;
        /// Hashes per second in one contract unit: 1e9 for GH/s, 1e6 for MH/s.
        uint256 unitHashrate;
        /// Smoothing window of the difficulty moving average, in blocks.
        uint256 emaWindowBlocks;
        /// Length of one funding interval, in blocks.
        uint256 fundingIntervalBlocks;
        /// Margin required to open, as a fraction of entry notional.
        uint256 initialMarginRatio;
        /// Equity below this fraction of entry notional makes a position liquidatable.
        uint256 maintenanceMarginRatio;
        /// Liquidator bounty as a fraction of entry notional, capped at what the position is paid.
        uint256 liquidationPenaltyRatio;
        /// Mark premium over the index when one side holds all open interest.
        uint256 premiumScale;
        /// Funding rate per interval per unit of premium.
        uint256 fundingK;
        /// Largest funding rate per interval, in either direction.
        uint256 fundingCap;
        /// Smallest entry notional of a position, in wei.
        uint256 minNotional;
    }

    /// @dev One side of the market.
    struct Side {
        /// Sum of the sizes of the side's open positions.
        uint256 openInterest;
        /// Wei held for the side: its positions' margin plus what it has won, less what it has lost.
        uint256 pot;
        /// Cumulative profit and loss per unit of size, scaled by ACC_PRECISION. Signed.
        int256 acc;
    }

    struct Position {
        address owner;
        bool isLong;
        /// Block the position was opened in.
        uint64 openedAtBlock;
        /// Index into the open position list.
        uint64 listIndex;
        /// Size in units of hashrate, 18 decimals (1e18 = one unit).
        uint128 size;
        /// Margin posted by the owner, in wei. Profit and loss are not folded into this.
        uint128 margin;
        /// The side accumulator when the position was opened.
        int256 entryAcc;
        /// `size * index` at entry, in wei. The denominator of both margin ratios.
        uint256 entryNotional;
    }

    /// @notice A position with the values that depend on the current block.
    struct PositionView {
        uint256 id;
        Position position;
        /// Margin plus accrued profit, loss and funding, as of this block. May be negative.
        int256 equity;
        /// What closing now would pay: equity, floored at zero and capped at the side's pot.
        uint256 closeValue;
        /// Equity below this is liquidatable.
        uint256 maintenanceMargin;
        /// Size that currently carries index exposure.
        uint256 effectiveSize;
        bool liquidatable;
    }

    /// @notice Market state as of this block, including accrual not yet written to storage.
    struct MarketView {
        uint256 blockNumber;
        uint256 index;
        uint256 mark;
        /// Funding rate per interval. Positive: longs pay shorts.
        int256 fundingRate;
        /// (longOI - shortOI) / (longOI + shortOI), 18 decimals.
        int256 skew;
        uint256 spotDifficulty;
        uint256 emaDifficulty;
        uint256 blockReward;
        uint256 longOpenInterest;
        uint256 shortOpenInterest;
        uint256 longPot;
        uint256 shortPot;
        uint256 totalMarginBalance;
        uint256 openPositionCount;
        uint256 lastAccrualBlock;
    }

    /// @dev Result of bringing the market forward to the current block.
    struct Accrual {
        uint256 index;
        uint256 emaDifficulty;
        int256 longAcc;
        int256 shortAcc;
        uint256 longPot;
        uint256 shortPot;
        /// Wei moved between the pots. Positive: shorts paid longs.
        int256 netToLongs;
        /// The losing pot could not cover the full amount.
        bool capped;
    }

    // ---------------------------------------------------------------------------------------------
    // Constants and immutables
    // ---------------------------------------------------------------------------------------------

    uint256 internal constant WAD = 1e18;
    /// @dev Accumulators carry profit per unit of size at 1e36 so that rounding stays below one wei
    ///      per position for any open interest the contract accepts.
    uint256 internal constant ACC_PRECISION = 1e36;

    /// @notice Smallest position size (one millionth of a unit).
    uint256 public constant MIN_SIZE = 1e12;
    /// @notice Largest open interest per side (1e12 units).
    uint256 public constant MAX_OPEN_INTEREST = 1e30;

    uint256 public immutable ERA_LENGTH;
    uint256 public immutable UNIT_HASHRATE;
    uint256 public immutable EMA_WINDOW_BLOCKS;
    uint256 public immutable FUNDING_INTERVAL_BLOCKS;
    uint256 public immutable INITIAL_MARGIN_RATIO;
    uint256 public immutable MAINTENANCE_MARGIN_RATIO;
    uint256 public immutable LIQUIDATION_PENALTY_RATIO;
    uint256 public immutable PREMIUM_SCALE;
    uint256 public immutable FUNDING_K;
    uint256 public immutable FUNDING_CAP;
    uint256 public immutable MIN_NOTIONAL;

    // ---------------------------------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------------------------------

    /// @notice Withdrawable balance per account, in wei.
    mapping(address account => uint256 balance) public marginBalance;
    /// @notice Sum of every account's withdrawable balance.
    uint256 public totalMarginBalance;

    Side internal _long;
    Side internal _short;

    mapping(uint256 id => Position position) internal _positions;
    uint256[] internal _openIds;
    /// @notice Id the next position will get. Ids start at 1 and are never reused.
    uint256 public nextPositionId = 1;

    /// @notice Moving average of difficulty as of `lastAccrualBlock`.
    uint256 public emaDifficulty;
    /// @notice Index as of `lastAccrualBlock`.
    uint256 public lastIndex;
    /// @notice Last block the market was brought forward in.
    uint256 public lastAccrualBlock;

    // ---------------------------------------------------------------------------------------------
    // Events
    // ---------------------------------------------------------------------------------------------

    event Deposited(address indexed account, uint256 amount);
    event Withdrawn(address indexed account, uint256 amount);
    event PositionOpened(
        uint256 indexed id,
        address indexed owner,
        bool isLong,
        uint256 size,
        uint256 margin,
        uint256 index,
        uint256 entryNotional
    );
    event PositionClosed(uint256 indexed id, address indexed owner, int256 equity, uint256 paid, uint256 index);
    event PositionLiquidated(
        uint256 indexed id,
        address indexed owner,
        address indexed liquidator,
        int256 equity,
        uint256 bounty,
        uint256 returned,
        uint256 index
    );
    event MarginAdded(uint256 indexed id, uint256 amount);
    event MarginRemoved(uint256 indexed id, uint256 amount);
    /// @param netToLongs Wei moved between the pots. Positive: shorts paid longs.
    /// @param capped The losing pot could not cover the full amount.
    event Accrued(uint256 indexed blockNumber, uint256 index, uint256 emaDifficulty, int256 netToLongs, bool capped);
    /// @param amount Wei spread over the positions that remain on the side. Negative: a loss the
    ///        leaving position could not cover. Positive: equity the leaving position was not paid.
    event Mutualised(uint256 indexed id, bool isLong, int256 amount);

    // ---------------------------------------------------------------------------------------------
    // Errors
    // ---------------------------------------------------------------------------------------------

    error InvalidParams();
    error NotProofOfWork();
    error ZeroAmount();
    error InsufficientBalance(uint256 available, uint256 required);
    error TransferFailed();
    error IndexUnavailable();
    error IndexOutOfRange(uint256 index, uint256 minIndex, uint256 maxIndex);
    error SizeTooSmall();
    error NotionalTooSmall(uint256 notional, uint256 minimum);
    error OpenInterestCap();
    error InsufficientMargin(uint256 provided, uint256 required);
    error UnknownPosition(uint256 id);
    error NotPositionOwner();
    error NotLiquidatable(int256 equity, uint256 maintenanceMargin);
    error SidePotTooSmall(uint256 pot, uint256 required);

    // ---------------------------------------------------------------------------------------------
    // Construction
    // ---------------------------------------------------------------------------------------------

    /// @dev Reads nothing from `msg.sender`, so the contract can be deployed through any CREATE2
    ///      factory and its address depends on the bytecode and `p` alone.
    constructor(Params memory p) {
        if (
            p.eraLength == 0 ||
            p.unitHashrate == 0 ||
            p.unitHashrate > 1e18 ||
            p.emaWindowBlocks == 0 ||
            p.emaWindowBlocks > 1e6 ||
            p.fundingIntervalBlocks == 0 ||
            p.fundingIntervalBlocks > 1e6 ||
            p.maintenanceMarginRatio == 0 ||
            p.initialMarginRatio <= p.maintenanceMarginRatio ||
            p.initialMarginRatio > 100 * WAD ||
            p.liquidationPenaltyRatio > p.maintenanceMarginRatio ||
            p.premiumScale >= WAD ||
            p.fundingK > 1000 * WAD ||
            p.fundingCap > WAD
        ) revert InvalidParams();

        ERA_LENGTH = p.eraLength;
        UNIT_HASHRATE = p.unitHashrate;
        EMA_WINDOW_BLOCKS = p.emaWindowBlocks;
        FUNDING_INTERVAL_BLOCKS = p.fundingIntervalBlocks;
        INITIAL_MARGIN_RATIO = p.initialMarginRatio;
        MAINTENANCE_MARGIN_RATIO = p.maintenanceMarginRatio;
        LIQUIDATION_PENALTY_RATIO = p.liquidationPenaltyRatio;
        PREMIUM_SCALE = p.premiumScale;
        FUNDING_K = p.fundingK;
        FUNDING_CAP = p.fundingCap;
        MIN_NOTIONAL = p.minNotional;

        // On a proof-of-stake chain the DIFFICULTY opcode returns a random 256-bit value and the
        // index would be meaningless. Refuse to deploy there.
        uint256 difficulty = _difficulty();
        if (difficulty == 0 || difficulty > type(uint128).max) revert NotProofOfWork();

        emaDifficulty = difficulty;
        lastAccrualBlock = block.number;
        lastIndex = Hashprice.index(Hashprice.blockReward(block.number, p.eraLength), difficulty, p.unitHashrate);
    }

    /// @notice Plain transfers are deposits.
    receive() external payable {
        _credit(msg.sender, msg.value);
    }

    // ---------------------------------------------------------------------------------------------
    // State-changing functions
    // ---------------------------------------------------------------------------------------------

    /// @notice Brings the index and funding forward to this block. Anyone may call it; every other
    ///         state-changing function does the same before it acts.
    /// @return index The index as of this block.
    function poke() external nonReentrant returns (uint256 index) {
        return _accrue();
    }

    /// @notice Adds `msg.value` to the caller's withdrawable balance.
    function deposit() external payable nonReentrant {
        if (msg.value == 0) revert ZeroAmount();
        _accrue();
        _credit(msg.sender, msg.value);
    }

    /// @notice Sends `amount` of the caller's withdrawable balance to the caller.
    function withdraw(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _accrue();
        _debit(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
        // slither-disable-next-line low-level-calls
        (bool ok, ) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice Opens a position at the current index, funded from the caller's balance. Any
    ///         `msg.value` is credited to that balance first.
    /// @param isLong True to receive the index, false to pay it.
    /// @param size Hashrate units, 18 decimals.
    /// @param margin Wei to lock. At least `INITIAL_MARGIN_RATIO` of `size * index`; margin sized
    ///        for `maxIndex` is enough wherever the index lands in the accepted range.
    /// @param minIndex Reverts if the index is below this. 0 for no lower bound.
    /// @param maxIndex Reverts if the index is above this. `type(uint256).max` for no upper bound.
    /// @return id The new position's id.
    function openPosition(
        bool isLong,
        uint256 size,
        uint256 margin,
        uint256 minIndex,
        uint256 maxIndex
    ) external payable nonReentrant returns (uint256 id) {
        _credit(msg.sender, msg.value);
        uint256 index = _accrue();

        if (index == 0) revert IndexUnavailable();
        if (index < minIndex || index > maxIndex) revert IndexOutOfRange(index, minIndex, maxIndex);
        if (size < MIN_SIZE) revert SizeTooSmall();

        Side storage side = isLong ? _long : _short;
        if (side.openInterest + size > MAX_OPEN_INTEREST) revert OpenInterestCap();

        uint256 notional = Math.mulDiv(size, index, WAD, Math.Rounding.Ceil);
        if (notional < MIN_NOTIONAL) revert NotionalTooSmall(notional, MIN_NOTIONAL);
        uint256 required = Math.mulDiv(notional, INITIAL_MARGIN_RATIO, WAD, Math.Rounding.Ceil);
        if (margin < required) revert InsufficientMargin(margin, required);

        _debit(msg.sender, margin);
        side.openInterest += size;
        side.pot += margin;

        id = nextPositionId++;
        _positions[id] = Position({
            owner: msg.sender,
            isLong: isLong,
            openedAtBlock: uint64(block.number),
            listIndex: uint64(_openIds.length),
            size: size.toUint128(),
            margin: margin.toUint128(),
            entryAcc: side.acc,
            entryNotional: notional
        });
        _openIds.push(id);

        emit PositionOpened(id, msg.sender, isLong, size, margin, index, notional);
    }

    /// @notice Closes the caller's position at the current index and credits what it is worth to
    ///         the caller's balance.
    /// @return paid Wei credited.
    function closePosition(uint256 positionId) external nonReentrant returns (uint256 paid) {
        uint256 index = _accrue();
        Position storage p = _position(positionId);
        address owner = p.owner;
        if (owner != msg.sender) revert NotPositionOwner();

        int256 equity;
        (equity, paid) = _settle(positionId, p);
        _credit(owner, paid);
        emit PositionClosed(positionId, owner, equity, paid, index);
    }

    /// @notice Moves `amount` from the caller's balance into a position's margin. Any `msg.value`
    ///         is credited to that balance first.
    function addMargin(uint256 positionId, uint256 amount) external payable nonReentrant {
        _credit(msg.sender, msg.value);
        if (amount == 0) revert ZeroAmount();
        _accrue();
        Position storage p = _position(positionId);
        if (p.owner != msg.sender) revert NotPositionOwner();

        _debit(msg.sender, amount);
        p.margin = (uint256(p.margin) + amount).toUint128();
        (p.isLong ? _long : _short).pot += amount;
        emit MarginAdded(positionId, amount);
    }

    /// @notice Moves `amount` of a position's margin back to the caller's balance. The position
    ///         must still meet the initial margin ratio afterwards.
    function removeMargin(uint256 positionId, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _accrue();
        Position storage p = _position(positionId);
        if (p.owner != msg.sender) revert NotPositionOwner();
        if (amount > p.margin) revert InsufficientBalance(p.margin, amount);

        Side storage side = p.isLong ? _long : _short;
        int256 equityAfter = _equity(p, side.acc) - int256(amount);
        uint256 required = Math.mulDiv(p.entryNotional, INITIAL_MARGIN_RATIO, WAD, Math.Rounding.Ceil);
        if (equityAfter < int256(required)) {
            revert InsufficientMargin(equityAfter > 0 ? uint256(equityAfter) : 0, required);
        }
        if (amount > side.pot) revert SidePotTooSmall(side.pot, amount);

        p.margin -= uint128(amount);
        side.pot -= amount;
        _credit(msg.sender, amount);
        emit MarginRemoved(positionId, amount);
    }

    /// @notice Closes a position whose equity is below its maintenance margin. Anyone may call it.
    ///         The caller is credited the bounty; the rest of what the position is worth goes to
    ///         its owner.
    /// @return bounty Wei credited to the caller.
    function liquidate(uint256 positionId) external nonReentrant returns (uint256 bounty) {
        uint256 index = _accrue();
        Position storage p = _position(positionId);
        address owner = p.owner;
        uint256 notional = p.entryNotional;

        uint256 maintenance = Math.mulDiv(notional, MAINTENANCE_MARGIN_RATIO, WAD);
        int256 equity = _equity(p, (p.isLong ? _long : _short).acc);
        if (equity >= int256(maintenance)) revert NotLiquidatable(equity, maintenance);

        uint256 paid;
        (equity, paid) = _settle(positionId, p);
        bounty = Math.min(paid, Math.mulDiv(notional, LIQUIDATION_PENALTY_RATIO, WAD));
        uint256 returned = paid - bounty;
        _credit(msg.sender, bounty);
        _credit(owner, returned);
        emit PositionLiquidated(positionId, owner, msg.sender, equity, bounty, returned, index);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice The hashprice index as of this block, in wei per unit of hashrate per day.
    function getIndex() external view returns (uint256) {
        return _computeAccrual().index;
    }

    /// @notice The synthetic mark: the index plus the skew premium.
    function getMark() external view returns (uint256) {
        return _mark(_computeAccrual().index);
    }

    /// @notice Funding rate per interval, 18 decimals. Positive: longs pay shorts.
    function getFundingRate() external view returns (int256) {
        return _fundingRate(_long.openInterest, _short.openInterest);
    }

    /// @notice Withdrawable balance of `account`, in wei.
    function getMarginBalance(address account) external view returns (uint256) {
        return marginBalance[account];
    }

    /// @notice The stored position. Reverts if it is not open.
    function getPosition(uint256 positionId) external view returns (Position memory) {
        return _position(positionId);
    }

    /// @notice Margin plus accrued profit, loss and funding as of this block. May be negative.
    function previewEquity(uint256 positionId) external view returns (int256) {
        Position storage p = _position(positionId);
        Accrual memory a = _computeAccrual();
        return _equity(p, p.isLong ? a.longAcc : a.shortAcc);
    }

    /// @notice A position with its equity, close value and liquidation status as of this block.
    function previewPosition(uint256 positionId) external view returns (PositionView memory) {
        _position(positionId);
        return _view(positionId, _computeAccrual());
    }

    /// @notice Number of open positions.
    function openPositionCount() external view returns (uint256) {
        return _openIds.length;
    }

    /// @notice A page of open positions, in list order. The order changes when positions close.
    function getOpenPositions(uint256 offset, uint256 limit) external view returns (PositionView[] memory page) {
        uint256 total = _openIds.length;
        if (offset >= total) return new PositionView[](0);
        uint256 count = Math.min(limit, total - offset);
        Accrual memory a = _computeAccrual();
        page = new PositionView[](count);
        for (uint256 i = 0; i < count; ++i) {
            page[i] = _view(_openIds[offset + i], a);
        }
    }

    /// @notice Market state as of this block.
    function getMarket() external view returns (MarketView memory m) {
        Accrual memory a = _computeAccrual();
        uint256 longOi = _long.openInterest;
        uint256 shortOi = _short.openInterest;
        m.blockNumber = block.number;
        m.index = a.index;
        m.mark = _mark(a.index);
        m.fundingRate = _fundingRate(longOi, shortOi);
        m.skew = _skew(longOi, shortOi);
        m.spotDifficulty = _difficulty();
        m.emaDifficulty = a.emaDifficulty;
        m.blockReward = Hashprice.blockReward(block.number, ERA_LENGTH);
        m.longOpenInterest = longOi;
        m.shortOpenInterest = shortOi;
        m.longPot = a.longPot;
        m.shortPot = a.shortPot;
        m.totalMarginBalance = totalMarginBalance;
        m.openPositionCount = _openIds.length;
        m.lastAccrualBlock = lastAccrualBlock;
    }

    /// @notice The deployment parameters.
    function getParams() external view returns (Params memory) {
        return
            Params({
                eraLength: ERA_LENGTH,
                unitHashrate: UNIT_HASHRATE,
                emaWindowBlocks: EMA_WINDOW_BLOCKS,
                fundingIntervalBlocks: FUNDING_INTERVAL_BLOCKS,
                initialMarginRatio: INITIAL_MARGIN_RATIO,
                maintenanceMarginRatio: MAINTENANCE_MARGIN_RATIO,
                liquidationPenaltyRatio: LIQUIDATION_PENALTY_RATIO,
                premiumScale: PREMIUM_SCALE,
                fundingK: FUNDING_K,
                fundingCap: FUNDING_CAP,
                minNotional: MIN_NOTIONAL
            });
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: accrual
    // ---------------------------------------------------------------------------------------------

    /// @dev Network difficulty of the current block. ETC is proof of work, so opcode 0x44 returns
    ///      difficulty there; the compiler names it `prevrandao`. Virtual so tests can drive it.
    function _difficulty() internal view virtual returns (uint256) {
        return block.prevrandao;
    }

    /// @dev Brings the market forward to this block and writes the result.
    function _accrue() internal returns (uint256) {
        if (block.number == lastAccrualBlock) return lastIndex;

        Accrual memory a = _computeAccrual();
        emaDifficulty = a.emaDifficulty;
        lastIndex = a.index;
        lastAccrualBlock = block.number;
        if (a.netToLongs != 0) {
            _long.acc = a.longAcc;
            _long.pot = a.longPot;
            _short.acc = a.shortAcc;
            _short.pot = a.shortPot;
        }
        emit Accrued(block.number, a.index, a.emaDifficulty, a.netToLongs, a.capped);
        return a.index;
    }

    /// @dev The market as of this block, from stored state. Nothing here can revert for any state
    ///      the contract can reach, because a revert would freeze every position.
    function _computeAccrual() internal view returns (Accrual memory a) {
        a.longAcc = _long.acc;
        a.shortAcc = _short.acc;
        a.longPot = _long.pot;
        a.shortPot = _short.pot;

        uint256 elapsed = block.number - lastAccrualBlock;
        if (elapsed == 0) {
            a.index = lastIndex;
            a.emaDifficulty = emaDifficulty;
            return a;
        }

        a.emaDifficulty = _nextEma(elapsed);
        a.index = Hashprice.index(Hashprice.blockReward(block.number, ERA_LENGTH), a.emaDifficulty, UNIT_HASHRATE);

        uint256 longOi = _long.openInterest;
        uint256 shortOi = _short.openInterest;
        uint256 matched = Math.min(longOi, shortOi);
        if (matched == 0) return a;

        // Profit and loss on the matched size. Positive: longs gain.
        uint256 prev = lastIndex;
        int256 owed =
            a.index >= prev
                ? int256(Math.mulDiv(matched, a.index - prev, WAD))
                : -int256(Math.mulDiv(matched, prev - a.index, WAD));

        // Funding on the matched size. A positive rate means longs are heavier and pay.
        int256 rate = _fundingRate(longOi, shortOi);
        if (rate > 0) {
            owed -= int256(_funding(matched, uint256(rate), elapsed, a.index));
        } else if (rate < 0) {
            owed += int256(_funding(matched, uint256(-rate), elapsed, a.index));
        }
        if (owed == 0) return a;

        bool longsWin = owed > 0;
        uint256 amount = longsWin ? uint256(owed) : uint256(-owed);
        uint256 loserPot = longsWin ? a.shortPot : a.longPot;
        if (amount > loserPot) {
            amount = loserPot;
            a.capped = true;
        }
        if (amount == 0) return a;

        // Round the loser's per-unit loss up and the winner's per-unit gain down, so the sum of
        // position equities on a side never exceeds its pot.
        if (longsWin) {
            a.shortPot -= amount;
            a.longPot += amount;
            a.shortAcc -= int256(Math.mulDiv(amount, ACC_PRECISION, shortOi, Math.Rounding.Ceil));
            a.longAcc += int256(Math.mulDiv(amount, ACC_PRECISION, longOi));
            a.netToLongs = int256(amount);
        } else {
            a.longPot -= amount;
            a.shortPot += amount;
            a.longAcc -= int256(Math.mulDiv(amount, ACC_PRECISION, longOi, Math.Rounding.Ceil));
            a.shortAcc += int256(Math.mulDiv(amount, ACC_PRECISION, shortOi));
            a.netToLongs = -int256(amount);
        }
    }

    /// @dev Moves the average towards the current difficulty by `elapsed / window`, at most all
    ///      the way. Sampling every block gives an exponential average with a window-block time
    ///      constant; sparser sampling weights the newest sample more.
    function _nextEma(uint256 elapsed) internal view returns (uint256) {
        uint256 ema = emaDifficulty;
        uint256 current = _difficulty();
        if (current == 0) return ema;
        uint256 weight = Math.min(elapsed, EMA_WINDOW_BLOCKS);
        return
            current >= ema
                ? ema + Math.mulDiv(current - ema, weight, EMA_WINDOW_BLOCKS)
                : ema - Math.mulDiv(ema - current, weight, EMA_WINDOW_BLOCKS);
    }

    /// @dev `rate * matched * index * elapsed / interval`, in wei.
    function _funding(uint256 matched, uint256 rate, uint256 elapsed, uint256 index) internal view returns (uint256) {
        // matched <= 1e30, rate <= 1e18, elapsed < 2^64: the product is below 2^224.
        return Math.mulDiv(matched * rate * elapsed, index, WAD * WAD * FUNDING_INTERVAL_BLOCKS);
    }

    function _skew(uint256 longOi, uint256 shortOi) internal pure returns (int256) {
        uint256 total = longOi + shortOi;
        if (total == 0) return 0;
        return
            longOi >= shortOi
                ? int256(Math.mulDiv(longOi - shortOi, WAD, total))
                : -int256(Math.mulDiv(shortOi - longOi, WAD, total));
    }

    /// @dev `clamp(FUNDING_K * premium, -FUNDING_CAP, FUNDING_CAP)` with `premium = PREMIUM_SCALE * skew`.
    function _fundingRate(uint256 longOi, uint256 shortOi) internal view returns (int256) {
        int256 skew = _skew(longOi, shortOi);
        uint256 magnitude = skew >= 0 ? uint256(skew) : uint256(-skew);
        uint256 premium = Math.mulDiv(magnitude, PREMIUM_SCALE, WAD);
        uint256 rate = Math.min(Math.mulDiv(premium, FUNDING_K, WAD), FUNDING_CAP);
        return skew >= 0 ? int256(rate) : -int256(rate);
    }

    function _mark(uint256 index) internal view returns (uint256) {
        int256 skew = _skew(_long.openInterest, _short.openInterest);
        uint256 magnitude = skew >= 0 ? uint256(skew) : uint256(-skew);
        uint256 premium = Math.mulDiv(index, Math.mulDiv(magnitude, PREMIUM_SCALE, WAD), WAD);
        return skew >= 0 ? index + premium : index - premium;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: positions and balances
    // ---------------------------------------------------------------------------------------------

    function _position(uint256 positionId) internal view returns (Position storage p) {
        p = _positions[positionId];
        if (p.owner == address(0)) revert UnknownPosition(positionId);
    }

    /// @dev Margin plus accrued profit and loss, rounded against the position.
    function _equity(Position storage p, int256 acc) internal view returns (int256) {
        int256 delta = acc - p.entryAcc;
        int256 pnl =
            delta >= 0
                ? int256(Math.mulDiv(p.size, uint256(delta), ACC_PRECISION))
                : -int256(Math.mulDiv(p.size, uint256(-delta), ACC_PRECISION, Math.Rounding.Ceil));
        return int256(uint256(p.margin)) + pnl;
    }

    /// @dev What a position with `equity` is paid when it leaves a side holding `pot`.
    function _closeValue(int256 equity, uint256 pot) internal pure returns (uint256) {
        return equity <= 0 ? 0 : Math.min(uint256(equity), pot);
    }

    /// @dev Removes a position from its side and returns its equity and what it is paid. The
    ///      difference between the two is spread over the positions that remain on the side.
    function _settle(uint256 positionId, Position storage p) internal returns (int256 equity, uint256 paid) {
        bool isLong = p.isLong;
        Side storage side = isLong ? _long : _short;

        equity = _equity(p, side.acc);
        paid = _closeValue(equity, side.pot);

        uint256 remaining = side.openInterest - p.size;
        side.openInterest = remaining;
        side.pot -= paid;

        int256 residual = equity - int256(paid);
        if (residual != 0 && remaining != 0) {
            // Rounded down in both directions: a shortfall is charged in full, an unpaid surplus
            // is credited without exceeding it.
            side.acc +=
                residual > 0
                    ? int256(Math.mulDiv(uint256(residual), ACC_PRECISION, remaining))
                    : -int256(Math.mulDiv(uint256(-residual), ACC_PRECISION, remaining, Math.Rounding.Ceil));
            emit Mutualised(positionId, isLong, residual);
        }

        // Swap-remove from the open list.
        uint256 slot = p.listIndex;
        uint256 lastId = _openIds[_openIds.length - 1];
        if (lastId != positionId) {
            _openIds[slot] = lastId;
            _positions[lastId].listIndex = uint64(slot);
        }
        _openIds.pop();
        delete _positions[positionId];
    }

    function _view(uint256 positionId, Accrual memory a) internal view returns (PositionView memory v) {
        Position storage p = _positions[positionId];
        bool isLong = p.isLong;
        uint256 longOi = _long.openInterest;
        uint256 shortOi = _short.openInterest;
        uint256 sideOi = isLong ? longOi : shortOi;

        v.id = positionId;
        v.position = p;
        v.equity = _equity(p, isLong ? a.longAcc : a.shortAcc);
        v.closeValue = _closeValue(v.equity, isLong ? a.longPot : a.shortPot);
        v.maintenanceMargin = Math.mulDiv(p.entryNotional, MAINTENANCE_MARGIN_RATIO, WAD);
        // The position is open, so its side's open interest is at least its size.
        v.effectiveSize = Math.mulDiv(p.size, Math.min(longOi, shortOi), sideOi);
        v.liquidatable = v.equity < int256(v.maintenanceMargin);
    }

    function _credit(address account, uint256 amount) internal {
        if (amount == 0) return;
        marginBalance[account] += amount;
        totalMarginBalance += amount;
        emit Deposited(account, amount);
    }

    function _debit(address account, uint256 amount) internal {
        uint256 balance = marginBalance[account];
        if (amount > balance) revert InsufficientBalance(balance, amount);
        unchecked {
            marginBalance[account] = balance - amount;
        }
        totalMarginBalance -= amount;
    }

    // slither-disable-end incorrect-equality
}
