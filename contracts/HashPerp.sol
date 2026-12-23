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
///  hashrate per day. `blockReward` is the ECIP-1017 schedule. `emaDifficulty` is an exponential
///  moving average of the DIFFICULTY opcode, sampled whenever the contract is touched.
///
///  Settlement follows difficulty only. At an era boundary the reward, and with it the index,
///  falls by a fifth in one block. That step is known years ahead, so it is left out of profit
///  and loss: nobody is paid for it and nobody pays.
///
///  Counterparty. There is no pool and no order book. Longs and shorts face each other through two
///  side pots. Only the matched amount `min(longOI, shortOI)` carries exposure; the heavier side is
///  scaled down pro rata. Every index move is therefore a transfer from one pot to the other and
///  the contract cannot owe more than it holds.
///
///  Funding. The synthetic mark is `index * (1 + premiumScale * skew)`, `skew = (L - S) / (L + S)`.
///  The heavier side pays `rate * effectiveSize * index` per funding interval and the lighter side
///  receives it: like profit and loss, funding accrues on the matched size only, so nobody pays
///  for exposure they do not have. Skew is what prices a scarce counterparty.
///
///  Fees. Whoever changes the match pays those it changes it for, on the exposure concerned and
///  not on nominal size. An entry pays the other side for the exposure it adds to the match and
///  its own side for the share of the match it takes from the positions already there. An exit
///  pays the other side for the exposure it removes and its own side for the exposure it leaves
///  them with: what it was paid for taking on. Each pays a flat fraction of that notional,
///  and the lead: the average lags difficulty, so the direction of the index is partly known in
///  advance, and whoever would gain from that move by entering, or escape it by leaving, pays it,
///  measured from this block's difficulty. The contract keeps nothing.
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
        /// Most blocks one sample of difficulty can stand for. A sample is evidence about its
        /// own block: after a longer gap the average is left behind rather than handed to the
        /// caller's block.
        uint256 emaSampleCapBlocks;
        /// Length of one funding interval, in blocks.
        uint256 fundingIntervalBlocks;
        /// Equity required to open, and to remain after removing margin, as a fraction of notional.
        uint256 initialMarginRatio;
        /// Equity below this fraction of notional makes a position liquidatable. At most 100%: a
        /// long holding its whole notional cannot lose more.
        uint256 maintenanceMarginRatio;
        /// Liquidator bounty as a fraction of notional.
        uint256 liquidationPenaltyRatio;
        /// Mark premium over the index when one side holds all open interest.
        uint256 premiumScale;
        /// Funding rate per interval per unit of premium.
        uint256 fundingK;
        /// Largest funding rate per interval, in either direction.
        uint256 fundingCap;
        /// Smallest entry notional of a position, in wei.
        uint256 minNotional;
        /// Flat part of the fee, as a fraction of the notional of the exposure an entry adds or
        /// takes and an exit removes. At most 10%.
        uint256 feeRatio;
        /// Largest open interest per side, in size units (18 decimals).
        uint256 maxOpenInterest;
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
        /// `size * index` at entry, in wei. A record: margin ratios use the current index.
        uint256 entryNotional;
    }

    /// @notice A position with the values that depend on the current block.
    struct PositionView {
        uint256 id;
        Position position;
        /// Margin plus accrued profit, loss and funding, as of this block. May be negative.
        int256 equity;
        /// What the position is worth to its owner before any exit fee: equity, floored at zero
        /// and capped at the side's pot.
        uint256 closeValue;
        /// What `closePosition` would take from `closeValue` in this block and pay to the
        /// positions that remain. A liquidation takes the bounty first and the fee from the rest.
        uint256 exitFee;
        /// `size * index` as of this block, in wei.
        uint256 notional;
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
    /// @dev Bound on `MAX_OPEN_INTEREST` (1e12 units). The arithmetic is checked against it.
    uint256 internal constant OPEN_INTEREST_BOUND = 1e30;

    uint256 public immutable ERA_LENGTH;
    uint256 public immutable UNIT_HASHRATE;
    uint256 public immutable EMA_WINDOW_BLOCKS;
    uint256 public immutable EMA_SAMPLE_CAP_BLOCKS;
    uint256 public immutable FUNDING_INTERVAL_BLOCKS;
    uint256 public immutable INITIAL_MARGIN_RATIO;
    uint256 public immutable MAINTENANCE_MARGIN_RATIO;
    uint256 public immutable LIQUIDATION_PENALTY_RATIO;
    uint256 public immutable PREMIUM_SCALE;
    uint256 public immutable FUNDING_K;
    uint256 public immutable FUNDING_CAP;
    uint256 public immutable MIN_NOTIONAL;
    uint256 public immutable FEE_RATIO;
    /// @notice Largest open interest per side.
    uint256 public immutable MAX_OPEN_INTEREST;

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

    /// @notice `amount` was added to `account`'s withdrawable balance: a deposit, the proceeds of
    ///         a close, margin taken out of a position, or a liquidation bounty.
    event Credited(address indexed account, uint256 amount);
    event Withdrawn(address indexed account, uint256 amount);
    /// @param feeToLongs Wei of entry fee paid to the long positions already open.
    /// @param feeToShorts Wei of entry fee paid to the short positions already open.
    event PositionOpened(
        uint256 indexed id,
        address indexed owner,
        bool isLong,
        uint256 size,
        uint256 margin,
        uint256 index,
        uint256 entryNotional,
        uint256 feeToLongs,
        uint256 feeToShorts
    );
    /// @param paid Wei credited to the owner, after the exit fee.
    /// @param feeToLongs Wei of exit fee paid to the long positions that remain.
    /// @param feeToShorts Wei of exit fee paid to the short positions that remain.
    event PositionClosed(
        uint256 indexed id,
        address indexed owner,
        int256 equity,
        uint256 paid,
        uint256 index,
        uint256 feeToLongs,
        uint256 feeToShorts
    );
    event PositionLiquidated(
        uint256 indexed id,
        address indexed owner,
        address indexed liquidator,
        int256 equity,
        uint256 bounty,
        uint256 returned,
        uint256 index,
        uint256 feeToLongs,
        uint256 feeToShorts
    );
    event MarginAdded(uint256 indexed id, uint256 amount);
    event MarginRemoved(uint256 indexed id, uint256 amount);
    /// @param netToLongs Wei moved between the pots. Positive: shorts paid longs.
    /// @param capped The losing pot could not cover the full amount.
    event Accrued(uint256 indexed blockNumber, uint256 index, uint256 emaDifficulty, int256 netToLongs, bool capped);
    /// @param amount Wei spread over the positions that remain on the side. Negative: a loss the
    ///        leaving position could not cover, or the part of a liquidation bounty it could not
    ///        pay. Positive: equity the leaving position was not paid.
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
    error PaidBelowMinimum(uint256 paid, uint256 minimum);
    error FeeAboveMaximum(uint256 fee, uint256 maximum);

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
            p.emaSampleCapBlocks == 0 ||
            p.fundingIntervalBlocks == 0 ||
            p.fundingIntervalBlocks > 1e6 ||
            p.maintenanceMarginRatio == 0 ||
            p.maintenanceMarginRatio > WAD ||
            p.initialMarginRatio <= p.maintenanceMarginRatio ||
            p.initialMarginRatio > 100 * WAD ||
            p.liquidationPenaltyRatio > p.maintenanceMarginRatio ||
            p.premiumScale >= WAD ||
            p.fundingK > 1000 * WAD ||
            p.fundingCap > WAD ||
            p.feeRatio > WAD / 10 ||
            p.maxOpenInterest < MIN_SIZE ||
            p.maxOpenInterest > OPEN_INTEREST_BOUND
        ) revert InvalidParams();

        ERA_LENGTH = p.eraLength;
        UNIT_HASHRATE = p.unitHashrate;
        EMA_WINDOW_BLOCKS = p.emaWindowBlocks;
        EMA_SAMPLE_CAP_BLOCKS = p.emaSampleCapBlocks;
        FUNDING_INTERVAL_BLOCKS = p.fundingIntervalBlocks;
        INITIAL_MARGIN_RATIO = p.initialMarginRatio;
        MAINTENANCE_MARGIN_RATIO = p.maintenanceMarginRatio;
        LIQUIDATION_PENALTY_RATIO = p.liquidationPenaltyRatio;
        PREMIUM_SCALE = p.premiumScale;
        FUNDING_K = p.fundingK;
        FUNDING_CAP = p.fundingCap;
        MIN_NOTIONAL = p.minNotional;
        FEE_RATIO = p.feeRatio;
        MAX_OPEN_INTEREST = p.maxOpenInterest;

        // On a proof-of-stake chain the DIFFICULTY opcode returns a random 256-bit value and the
        // index would be meaningless. Refuse to deploy there.
        uint256 difficulty = _difficulty();
        if (difficulty == 0 || difficulty > type(uint128).max) revert NotProofOfWork();

        emaDifficulty = difficulty;
        lastAccrualBlock = block.number;
        uint256 index = Hashprice.index(Hashprice.blockReward(block.number, p.eraLength), difficulty, p.unitHashrate);
        // An era length or a unit that puts the index at zero here would leave a market nobody
        // can open a position in.
        if (index == 0) revert IndexUnavailable();
        lastIndex = index;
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
    ///         `msg.value` is credited to that balance first. The entry fee is taken from the
    ///         balance on top of `margin`.
    /// @param isLong True to receive the index, false to pay it.
    /// @param size Hashrate units, 18 decimals.
    /// @param margin Wei to lock. At least `INITIAL_MARGIN_RATIO` of `size * index`; margin sized
    ///        for `maxIndex` is enough wherever the index lands in the accepted range.
    /// @param minIndex Reverts if the index is below this. 0 for no lower bound.
    /// @param maxIndex Reverts if the index is above this. `type(uint256).max` for no upper bound.
    /// @param maxFee Reverts if the entry fee is above this. The fee depends on the index, on
    ///        this block's difficulty and on which side is heavier when the call is mined; see
    ///        `previewEntryFee`. Pass that quote with a small tolerance: an entry that accepts any
    ///        fee can be put behind another in its block and made to pay the lead it was owed.
    /// @return id The new position's id.
    function openPosition(
        bool isLong,
        uint256 size,
        uint256 margin,
        uint256 minIndex,
        uint256 maxIndex,
        uint256 maxFee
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

        (uint256 feeToLongs, uint256 feeToShorts) = _chargeEntry(isLong, size, index, margin, maxFee);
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

        emit PositionOpened(id, msg.sender, isLong, size, margin, index, notional, feeToLongs, feeToShorts);
    }

    /// @notice Closes the caller's position at the current index and credits what it is worth to
    ///         the caller's balance.
    /// @param minPaid Reverts if the position would be paid less than this, after the exit fee.
    ///        What a position is paid depends on the index and the difficulty of the block that
    ///        mines the call, on what its side's pot holds and on how much of it is matched; see
    ///        `previewPosition`. 0 for no bound.
    /// @return paid Wei credited.
    function closePosition(uint256 positionId, uint256 minPaid) external nonReentrant returns (uint256 paid) {
        uint256 index = _accrue();
        Position storage p = _position(positionId);
        address owner = p.owner;
        if (owner != msg.sender) revert NotPositionOwner();

        Exit memory x = _exit(positionId, p, index, 0);
        paid = x.paid;
        if (paid < minPaid) revert PaidBelowMinimum(paid, minPaid);

        _credit(owner, paid);
        emit PositionClosed(positionId, owner, x.equity, paid, index, x.feeToLongs, x.feeToShorts);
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
    ///         must still meet the initial margin ratio at the current index afterwards.
    function removeMargin(uint256 positionId, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 index = _accrue();
        Position storage p = _position(positionId);
        if (p.owner != msg.sender) revert NotPositionOwner();
        if (amount > p.margin) revert InsufficientBalance(p.margin, amount);

        Side storage side = p.isLong ? _long : _short;
        int256 equityAfter = _equity(p, side.acc) - int256(amount);
        uint256 notional = Math.mulDiv(p.size, index, WAD, Math.Rounding.Ceil);
        uint256 required = Math.mulDiv(notional, INITIAL_MARGIN_RATIO, WAD, Math.Rounding.Ceil);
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
    ///         The caller is credited the bounty. What the position is worth beyond the bounty
    ///         pays the exit fee, as a close would, and the rest goes to its owner. What the
    ///         position cannot pay of the bounty comes from its side's pot, so that a position
    ///         with nothing left is still worth removing.
    /// @return bounty Wei credited to the caller.
    function liquidate(uint256 positionId) external nonReentrant returns (uint256 bounty) {
        uint256 index = _accrue();
        Position storage p = _position(positionId);
        address owner = p.owner;
        bool isLong = p.isLong;

        uint256 penalty;
        {
            uint256 notional = Math.mulDiv(p.size, index, WAD);
            uint256 maintenance = Math.mulDiv(notional, MAINTENANCE_MARGIN_RATIO, WAD);
            int256 current = _equity(p, (isLong ? _long : _short).acc);
            if (current >= int256(maintenance)) revert NotLiquidatable(current, maintenance);
            penalty = Math.mulDiv(notional, LIQUIDATION_PENALTY_RATIO, WAD);
        }

        // Being liquidated is not a cheaper way out than closing: the fee is charged as well.
        Exit memory x = _exit(positionId, p, index, penalty);
        bounty = x.bounty;
        if (bounty < penalty) bounty += _takeFromSide(positionId, isLong, penalty - bounty);

        _credit(msg.sender, bounty);
        _credit(owner, x.paid);
        emit PositionLiquidated(
            positionId,
            owner,
            msg.sender,
            x.equity,
            bounty,
            x.paid,
            index,
            x.feeToLongs,
            x.feeToShorts
        );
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

    /// @notice What opening `size` on a side would cost in this block, on top of margin, by the
    ///         side whose positions would receive it. The fee is the sum. A call mined later can
    ///         be charged more or less; bound it with `maxFee`.
    function previewEntryFee(bool isLong, uint256 size) external view returns (uint256 toLongs, uint256 toShorts) {
        return _entryFee(isLong, size, _computeAccrual().index);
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
                emaSampleCapBlocks: EMA_SAMPLE_CAP_BLOCKS,
                fundingIntervalBlocks: FUNDING_INTERVAL_BLOCKS,
                initialMarginRatio: INITIAL_MARGIN_RATIO,
                maintenanceMarginRatio: MAINTENANCE_MARGIN_RATIO,
                liquidationPenaltyRatio: LIQUIDATION_PENALTY_RATIO,
                premiumScale: PREMIUM_SCALE,
                fundingK: FUNDING_K,
                fundingCap: FUNDING_CAP,
                minNotional: MIN_NOTIONAL,
                feeRatio: FEE_RATIO,
                maxOpenInterest: MAX_OPEN_INTEREST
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

        uint256 reward = Hashprice.blockReward(block.number, ERA_LENGTH);
        uint256 previousEma = emaDifficulty;
        a.emaDifficulty = _nextEma(previousEma, elapsed);
        a.index = Hashprice.index(reward, a.emaDifficulty, UNIT_HASHRATE);

        uint256 longOi = _long.openInterest;
        uint256 shortOi = _short.openInterest;
        uint256 matched = Math.min(longOi, shortOi);
        if (matched == 0) return a;

        // Profit and loss on the matched size. Positive: longs gain. The earlier index is taken at
        // this block's reward, so that a change of era between the two moves nothing: within an
        // era this is `lastIndex`.
        uint256 prev = Hashprice.index(reward, previousEma, UNIT_HASHRATE);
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

    /// @dev Moves the average towards the current difficulty by `1 - (1 - 1/W)^n`: what `n`
    ///      samples of this block's difficulty, one per block, would have done. `n` is the blocks
    ///      since the last sample, capped: this block's difficulty says little about a long gap,
    ///      so it is not allowed to stand for one, and whoever ends a gap cannot hand the average
    ///      to the block of their choosing.
    function _nextEma(uint256 ema, uint256 elapsed) internal view returns (uint256) {
        uint256 current = _difficulty();
        if (current == 0) return ema;
        uint256 weight = WAD - _decay(Math.min(elapsed, EMA_SAMPLE_CAP_BLOCKS));
        return
            current >= ema
                ? ema + Math.mulDiv(current - ema, weight, WAD)
                : ema - Math.mulDiv(ema - current, weight, WAD);
    }

    /// @dev `(1 - 1/W)^n` at 18 decimals, by repeated squaring. Each product is of two values no
    ///      greater than `WAD` and is rescaled before the next: that is what a fixed-point power
    ///      is. The result is within a few thousand parts in 1e18 of the exact value.
    function _decay(uint256 n) internal view returns (uint256 result) {
        uint256 base = WAD - WAD / EMA_WINDOW_BLOCKS;
        result = WAD;
        while (n != 0 && result != 0) {
            // slither-disable-next-line divide-before-multiply
            if (n & 1 != 0) result = (result * base) / WAD;
            // slither-disable-next-line divide-before-multiply
            base = (base * base) / WAD;
            n >>= 1;
        }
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

    /// @dev How far this block's difficulty has already moved the index beyond its average, in
    ///      one direction: the rise still to come when `rising`, the fall still to come when not.
    ///      Zero in the other direction, and zero when the block has no difficulty to read.
    function _lead(bool rising, uint256 index) internal view returns (uint256) {
        uint256 current = _difficulty();
        if (current == 0) return 0;
        uint256 spot = Hashprice.index(Hashprice.blockReward(block.number, ERA_LENGTH), current, UNIT_HASHRATE);
        if (rising) return spot > index ? spot - index : 0;
        return index > spot ? index - spot : 0;
    }

    /// @dev The fee on `exposure` units of matched size: the flat fraction of its notional, and
    ///      the lead on it, each rounded up.
    function _feeOn(uint256 exposure, uint256 index, uint256 lead) internal view returns (uint256) {
        return
            Math.mulDiv(Math.mulDiv(exposure, index, WAD, Math.Rounding.Ceil), FEE_RATIO, WAD, Math.Rounding.Ceil) +
            Math.mulDiv(exposure, lead, WAD, Math.Rounding.Ceil);
    }

    /// @dev The fee to open `size` at `index` in this block, by the side whose positions receive
    ///      it. The fee is charged on exposure, not on size:
    ///
    ///      - what the entry adds to the matched size is exposure the other side did not have,
    ///        taken on by an entrant who chose the moment. Its fee goes to the other side;
    ///      - what the positions already on the entrant's side lose of their share of the match
    ///        is exposure taken from them. Its fee goes to them.
    ///
    ///      An entry that neither adds to the match nor takes from anybody is free: there is
    ///      nobody it is at the expense of. A long pays the lead when the index is about to rise,
    ///      a short when it is about to fall.
    function _entryFee(
        bool isLong,
        uint256 size,
        uint256 index
    ) internal view returns (uint256 toLongs, uint256 toShorts) {
        uint256 own = (isLong ? _long : _short).openInterest;
        uint256 opposite = (isLong ? _short : _long).openInterest;
        uint256 matchedBefore = Math.min(own, opposite);
        uint256 matchedAfter = Math.min(own + size, opposite);
        uint256 given = matchedAfter - matchedBefore;
        // The positions already there held all of the match and keep `own / (own + size)` of it.
        uint256 taken = own == 0 ? 0 : matchedBefore - Math.mulDiv(matchedAfter, own, own + size);

        uint256 lead = _lead(isLong, index);
        uint256 toOpposite = _feeOn(given, index, lead);
        uint256 toOwn = _feeOn(taken, index, lead);
        (toLongs, toShorts) = isLong ? (toOwn, toOpposite) : (toOpposite, toOwn);
    }

    /// @dev The fee for a position of `size` to leave at `index` in this block, before it is
    ///      capped at what the position is paid. The mirror of the entry fee:
    ///
    ///      - what the exit removes from the matched size is exposure the other side loses, at a
    ///        moment the leaver chose. Its fee goes to the other side;
    ///      - the rest of the leaver's exposure passes to the positions that stay on its side.
    ///        Its fee goes to them. A position was paid for the exposure it took on and cannot
    ///        hand it to its neighbours and keep the payment.
    ///
    ///      The lead here is the move the leaver is escaping: a long pays it when the index is
    ///      about to fall, a short when it is about to rise. A position with no exposure leaves
    ///      free.
    function _exitFee(
        bool isLong,
        uint256 size,
        uint256 index
    ) internal view returns (uint256 toOpposite, uint256 toOwn) {
        uint256 own = (isLong ? _long : _short).openInterest;
        uint256 opposite = (isLong ? _short : _long).openInterest;
        uint256 matched = Math.min(own, opposite);
        uint256 removed = matched - Math.min(own - size, opposite);
        uint256 exposed = Math.mulDiv(size, matched, own);

        uint256 lead = _lead(!isLong, index);
        toOpposite = _feeOn(removed, index, lead);
        // Rounding can leave `exposed` a wei under `removed` when they are equal in truth.
        if (exposed > removed) toOwn = _feeOn(exposed - removed, index, lead);
    }

    /// @dev What leaving did for a position.
    struct Exit {
        /// Its equity when it left. May be negative.
        int256 equity;
        /// What was set aside before the fee: a liquidation bounty, as far as the position could pay.
        uint256 bounty;
        /// What is left for the owner, after the bounty and the fee.
        uint256 paid;
        uint256 feeToLongs;
        uint256 feeToShorts;
    }

    /// @dev Removes a position from its side and pays the exit fee to the positions that remain.
    ///      `bounty` comes out of what the position is paid first, the fee out of the rest: the
    ///      fee cannot exceed what is there.
    function _exit(
        uint256 positionId,
        Position storage p,
        uint256 index,
        uint256 bounty
    ) internal returns (Exit memory x) {
        bool isLong = p.isLong;
        (uint256 feeToOpposite, uint256 feeToOwn) = _exitFee(isLong, p.size, index);
        uint256 left;
        (x.equity, left) = _settle(positionId, p);

        x.bounty = Math.min(bounty, left);
        left -= x.bounty;
        feeToOpposite = Math.min(feeToOpposite, left);
        left -= feeToOpposite;
        feeToOwn = Math.min(feeToOwn, left);
        x.paid = left - feeToOwn;

        _payFee(isLong ? _short : _long, feeToOpposite);
        _payFee(isLong ? _long : _short, feeToOwn);
        (x.feeToLongs, x.feeToShorts) = isLong ? (feeToOwn, feeToOpposite) : (feeToOpposite, feeToOwn);
    }

    /// @dev Takes `margin` and the entry fee from the caller's balance and pays the fee out. Call
    ///      before the new position is added to its side.
    function _chargeEntry(
        bool isLong,
        uint256 size,
        uint256 index,
        uint256 margin,
        uint256 maxFee
    ) internal returns (uint256 toLongs, uint256 toShorts) {
        (toLongs, toShorts) = _entryFee(isLong, size, index);
        uint256 fee = toLongs + toShorts;
        if (fee > maxFee) revert FeeAboveMaximum(fee, maxFee);
        _debit(msg.sender, margin + fee);
        _payFee(_long, toLongs);
        _payFee(_short, toShorts);
    }

    /// @dev Shares `amount` among a side's positions by size. Rounded down: the positions are
    ///      credited no more than was paid.
    function _payFee(Side storage side, uint256 amount) internal {
        if (amount == 0) return;
        side.pot += amount;
        side.acc += int256(Math.mulDiv(amount, ACC_PRECISION, side.openInterest));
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

    /// @dev Takes up to `amount` from a side's pot and charges it to the positions on the side.
    /// @return taken Wei taken: `amount`, or the whole pot if it holds less.
    function _takeFromSide(uint256 positionId, bool isLong, uint256 amount) internal returns (uint256 taken) {
        Side storage side = isLong ? _long : _short;
        taken = Math.min(amount, side.pot);
        if (taken == 0) return 0;
        side.pot -= taken;
        uint256 openInterest = side.openInterest;
        // With nobody left on the side the pot holds only rounding dust, which has no owner.
        if (openInterest != 0) {
            side.acc -= int256(Math.mulDiv(taken, ACC_PRECISION, openInterest, Math.Rounding.Ceil));
            emit Mutualised(positionId, isLong, -int256(taken));
        }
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
        (uint256 feeToOpposite, uint256 feeToOwn) = _exitFee(isLong, p.size, a.index);
        v.exitFee = Math.min(v.closeValue, feeToOpposite + feeToOwn);
        v.notional = Math.mulDiv(p.size, a.index, WAD);
        v.maintenanceMargin = Math.mulDiv(v.notional, MAINTENANCE_MARGIN_RATIO, WAD);
        // The position is open, so its side's open interest is at least its size.
        v.effectiveSize = Math.mulDiv(p.size, Math.min(longOi, shortOi), sideOi);
        v.liquidatable = v.equity < int256(v.maintenanceMargin);
    }

    function _credit(address account, uint256 amount) internal {
        if (amount == 0) return;
        marginBalance[account] += amount;
        totalMarginBalance += amount;
        emit Credited(account, amount);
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
