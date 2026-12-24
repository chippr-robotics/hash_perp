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
///  Index. A unit of hashrate earns `86400 * unitHashrate * blockReward(height) / difficulty` a
///  day at one block's difficulty. `blockReward` is the ECIP-1017 schedule and `difficulty` is the
///  DIFFICULTY opcode of the block that reads it. The index is that figure at this block's reward
///  and the mean of one over difficulty across a window of readings, a day's worth on ETC: the
///  window is cut into buckets of `readingBlocks` blocks and the first call in a bucket reads the
///  difficulty of its block. Hashrate follows the hour of the day, and an index at one block's
///  difficulty would carry the hour; a mean over a day does not. While the window holds fewer
///  than `minReadings` readings there is no index: nothing is executed, liquidated or accrued
///  until enough calls have been made, and anyone can make them.
///
///  Readings are paid for. Every request, besides the bounty for its execution, fills a pot up
///  to a reading bounty for each bucket of its notice and of one window more. The caller that
///  takes a bucket's reading is paid one bounty from that pot. So for as long as any request is
///  waiting, a bucket nobody has read is money for whoever reads it, and no one account can
///  stop the index by keeping quiet; and requests pay, between them, what readers were paid.
///  With no request for longer than that the pot runs out and readings are a favour again.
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
///  Notice. Nothing is opened or closed at the index of the block that asks. Difficulty follows
///  hashrate over hours and the mean follows difficulty over its window, so the direction of the
///  index is partly public before it moves, and a trade at the current index would be a trade on
///  that. The notice has to outlast the window for the same reason. A position is requested, and becomes
///  active `noticeBlocks` later at the index of that time; a close is requested, and happens
///  `noticeBlocks` later at the index of that time. Requests are binding and are executed first
///  in, first out, by whoever touches the contract once they are due, for a bounty the requester
///  paid. The requester does not choose the block; whoever executes first does, and the bounty
///  is there so that somebody executes as soon as a request is due.
///
///  Liquidation. A position whose equity is below its maintenance margin is not removed: anyone
///  may give notice for it, for a penalty taken from the position, and it then leaves like any
///  other, `noticeBlocks` later. Removing it at once would be a way out without notice, open to
///  an owner who chooses not to add margin. Only a position below the much lower close-out
///  margin is removed in the block that finds it so.
///
///  Funding. The synthetic mark is `index * (1 + premiumScale * skew)`, `skew = (L - S) / (L + S)`.
///  The heavier side pays `rate * effectiveSize * index` per funding interval and the lighter side
///  receives it: like profit and loss, funding accrues on the matched size only, so nobody pays
///  for exposure they do not have. Skew is what prices a scarce counterparty. There is no other
///  fee between positions, and the contract keeps nothing: what a request pays goes to whoever
///  executes it and whoever takes the readings.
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
    /// @dev The constructor refuses values the arithmetic cannot take. It does not judge whether a
    ///      set makes a market worth using: a limit below the smallest position, no bounties or a
    ///      notice of one block all pass. `scripts/deploy/create2.js` refuses those.
    struct Params {
        /// ECIP-1017 era length in blocks: 5,000,000 on ETC, 2,000,000 on Mordor.
        uint256 eraLength;
        /// Hashes per second in one contract unit: 1e9 for GH/s, 1e6 for MH/s.
        uint256 unitHashrate;
        /// Blocks between a request to open or close and the earliest block it is executed in.
        uint256 noticeBlocks;
        /// Blocks in one bucket of the index's window. The first call in a bucket reads difficulty.
        uint256 readingBlocks;
        /// Buckets in the window: the index is the mean of the readings in the last this many.
        uint256 windowReadings;
        /// Readings the window must hold for there to be an index.
        uint256 minReadings;
        /// Length of one funding interval, in blocks.
        uint256 fundingIntervalBlocks;
        /// Equity required to open, and to remain after removing margin, as a fraction of notional.
        uint256 initialMarginRatio;
        /// Equity below this fraction of notional lets anyone give notice for a position. At most
        /// 100%: a long holding its whole notional cannot lose more.
        uint256 maintenanceMarginRatio;
        /// Equity below this fraction of notional lets anyone remove a position at once. Below
        /// maintenance, and at least the penalty.
        uint256 closeoutMarginRatio;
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
        /// Largest open interest per side, in size units (18 decimals), counting positions that
        /// are waiting out their notice.
        uint256 maxOpenInterest;
        /// Wei a request pays to whoever executes it.
        uint256 executionBounty;
        /// Wei paid to whoever takes a bucket's reading, while the readings pot holds it. Every
        /// request leaves the pot holding the readings of its notice and of one window more.
        uint256 readingBounty;
    }

    /// @dev One side of the market.
    struct Side {
        /// Sum of the sizes of the side's active positions.
        uint256 openInterest;
        /// Sum of the sizes of the positions requested for the side and not yet active.
        uint256 pending;
        /// Wei held for the side: its positions' margin plus what it has won, less what it has lost.
        uint256 pot;
        /// Cumulative profit and loss per unit of size, scaled by ACC_PRECISION. Signed.
        int256 acc;
    }

    struct Position {
        address owner;
        bool isLong;
        /// False while the position waits out its notice. It is then on no side: it has no
        /// exposure, pays and receives nothing, and cannot be liquidated.
        bool active;
        /// Index into the position list.
        uint64 listIndex;
        /// Size in units of hashrate, 18 decimals (1e18 = one unit).
        uint128 size;
        /// Margin posted by the owner, in wei. Profit and loss are not folded into this.
        uint128 margin;
        /// The side accumulator when the position became active.
        int256 entryAcc;
        /// First block the position can be made active in.
        uint64 activeFromBlock;
        /// First block the position can be closed in. Zero while no close has been requested.
        uint64 closeFromBlock;
    }

    /// @dev The reading of one bucket. Buckets are numbered from one: zero is a slot never used.
    struct Reading {
        uint64 bucket;
        /// `Hashprice.inverse` of the difficulty read.
        uint192 inverse;
    }

    /// @dev The window as of the last bucket a call was made in.
    struct Window {
        uint64 bucket;
        /// Readings in the window and their sum.
        uint16 count;
        uint176 sum;
    }

    /// @dev A request waiting for its notice to run out. Requests are executed in the order made.
    struct Request {
        uint64 positionId;
        /// First block the request can be executed in.
        uint64 executableFromBlock;
        /// False: make the position active. True: close it.
        bool isClose;
    }

    /// @notice A position with the values that depend on the current block.
    struct PositionView {
        uint256 id;
        Position position;
        /// Margin plus accrued profit, loss and funding, as of this block. May be negative.
        int256 equity;
        /// What the position would be paid if it were closed in this block: equity, floored at
        /// zero and capped at the side's pot. For a position not yet active, its margin.
        uint256 closeValue;
        /// `size * index` as of this block, in wei.
        uint256 notional;
        /// Equity below this lets anyone give notice for the position.
        uint256 maintenanceMargin;
        /// Size that currently carries index exposure.
        uint256 effectiveSize;
        /// Whether `liquidate` would succeed in this block. Never while there is no index.
        bool liquidatable;
        /// Whether its equity is below the close-out margin, where `liquidate` removes the
        /// position at once and does not give notice for it.
        bool closeout;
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
        /// This block's difficulty, and what the index would be at it alone.
        uint256 difficulty;
        uint256 spotIndex;
        /// Readings in the window as of this block. With fewer than `minReadings` there is no
        /// index: `ready` is false and `index` is the last one there was.
        uint256 readings;
        bool ready;
        uint256 blockReward;
        uint256 longOpenInterest;
        uint256 shortOpenInterest;
        /// Size requested for each side and not yet active.
        uint256 longPending;
        uint256 shortPending;
        uint256 longPot;
        uint256 shortPot;
        /// Margin of the positions that are not yet active.
        uint256 pendingMargin;
        uint256 totalMarginBalance;
        /// Wei held to pay for readings, and what a call in this block would be credited from it
        /// for taking this bucket's reading: nothing if the bucket has one. A call that reverts
        /// takes no reading and is paid nothing.
        uint256 readingPot;
        uint256 readingDue;
        /// What a request made in this block takes from the caller's balance besides margin: the
        /// execution bounty and what the pot is short of, after the reading such a call would
        /// take and be credited. At most `REQUEST_PRICE`.
        uint256 requestPrice;
        uint256 positionCount;
        /// Requests not yet executed, how many of them are due as of this block, and the first
        /// block the oldest of them can be executed in (zero when there is none).
        uint256 queuedRequests;
        uint256 dueRequests;
        uint256 nextExecutableFromBlock;
        uint256 lastAccrualBlock;
    }

    /// @dev Result of bringing the market forward to the current block.
    struct Accrual {
        uint256 index;
        uint256 difficulty;
        /// Mean of the window's readings, the window itself, and whether this block adds one.
        uint256 inverse;
        Window window;
        bool read;
        /// The window holds enough readings for an index.
        bool ready;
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
    /// @dev The first call after a silence looks at one stored reading for every bucket that has
    ///      begun since the last call, up to a window of them. This bounds what that call costs.
    uint256 internal constant MAX_WINDOW_READINGS = 256;

    uint256 public immutable ERA_LENGTH;
    uint256 public immutable UNIT_HASHRATE;
    uint256 public immutable NOTICE_BLOCKS;
    uint256 public immutable READING_BLOCKS;
    uint256 public immutable WINDOW_READINGS;
    uint256 public immutable MIN_READINGS;
    uint256 public immutable FUNDING_INTERVAL_BLOCKS;
    uint256 public immutable INITIAL_MARGIN_RATIO;
    uint256 public immutable MAINTENANCE_MARGIN_RATIO;
    uint256 public immutable CLOSEOUT_MARGIN_RATIO;
    uint256 public immutable LIQUIDATION_PENALTY_RATIO;
    uint256 public immutable PREMIUM_SCALE;
    uint256 public immutable FUNDING_K;
    uint256 public immutable FUNDING_CAP;
    uint256 public immutable MIN_NOTIONAL;
    /// @notice Largest open interest per side, positions waiting out their notice included.
    uint256 public immutable MAX_OPEN_INTEREST;
    /// @notice Wei a request pays to whoever executes it.
    uint256 public immutable EXECUTION_BOUNTY;
    /// @notice Wei paid to the caller that takes a bucket's reading, out of `readingPot`.
    uint256 public immutable READING_BOUNTY;
    /// @notice The most a request costs besides margin: the execution bounty, and a reading
    ///         bounty for every bucket of the notice and of one window more. A request pays the
    ///         execution bounty and whatever `readingPot` is short of those readings, so the
    ///         reading of every bucket is paid in full for as long as any request is waiting out
    ///         its notice, and requests together pay what readers are paid. `getMarket` returns
    ///         what a request made in the current block pays.
    uint256 public immutable REQUEST_PRICE;

    /// @notice Requests any call that touches the market executes before it acts, when they are
    ///         due. `poke` executes as many as its caller asks for.
    uint256 public constant REQUESTS_PER_CALL = 2;

    // ---------------------------------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------------------------------

    /// @notice Withdrawable balance per account, in wei.
    mapping(address account => uint256 balance) public marginBalance;
    /// @notice Sum of every account's withdrawable balance.
    uint256 public totalMarginBalance;
    /// @notice Wei held to pay for readings. Each request fills it to
    ///         `REQUEST_PRICE - EXECUTION_BOUNTY`, `fundReadings` adds to it, and each reading
    ///         takes `READING_BOUNTY` from it, or what is left.
    uint256 public readingPot;

    Side internal _long;
    Side internal _short;

    mapping(uint256 id => Position position) internal _positions;
    uint256[] internal _ids;
    /// @notice Id the next position will get. Ids start at 1 and are never reused.
    uint256 public nextPositionId = 1;

    Request[] internal _requests;
    /// @notice Position of the oldest request not yet executed in the list of all requests made.
    uint256 public nextRequest;
    /// @notice Margin of the positions that are not yet active, in wei.
    uint256 public pendingMargin;

    mapping(uint256 slot => Reading reading) internal _readings;
    Window internal _window;
    /// @notice Mean of the window's readings as of `lastAccrualBlock`, as `Hashprice.inverse`.
    uint256 public lastInverse;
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
    /// @notice A position was requested. It becomes active when the request is executed, in
    ///         `activeFromBlock` or later.
    event PositionRequested(
        uint256 indexed id,
        address indexed owner,
        bool isLong,
        uint256 size,
        uint256 margin,
        uint256 activeFromBlock
    );
    /// @notice A requested position became active at `index`.
    event PositionOpened(uint256 indexed id, address indexed owner, bool isLong, uint256 size, uint256 index);
    /// @notice A close was requested. It happens when the request is executed, in `closeFromBlock`
    ///         or later.
    event CloseRequested(uint256 indexed id, address indexed owner, uint256 closeFromBlock);
    /// @param paid Wei credited to the owner.
    event PositionClosed(uint256 indexed id, address indexed owner, int256 equity, uint256 paid, uint256 index);
    /// @notice `liquidator` gave notice for a position below its maintenance margin and was
    ///         credited `bounty` from it. A `CloseRequested` for the position precedes this.
    event LiquidationNotice(
        uint256 indexed id,
        address indexed owner,
        address indexed liquidator,
        int256 equity,
        uint256 bounty,
        uint256 index
    );
    /// @notice A position below its close-out margin was removed.
    event PositionLiquidated(
        uint256 indexed id,
        address indexed owner,
        address indexed liquidator,
        int256 equity,
        uint256 bounty,
        uint256 returned,
        uint256 index
    );
    /// @notice `executor` executed a request and was credited the bounty.
    event RequestExecuted(uint256 indexed id, bool isClose, address indexed executor);
    event MarginAdded(uint256 indexed id, uint256 amount);
    event MarginRemoved(uint256 indexed id, uint256 amount);
    /// @param netToLongs Wei moved between the pots. Positive: shorts paid longs.
    /// @param capped The losing pot could not cover the full amount.
    event Accrued(uint256 indexed blockNumber, uint256 index, uint256 difficulty, int256 netToLongs, bool capped);
    /// @notice The first call in a bucket read `difficulty`. The window now holds `readings`, and
    ///         `reader` was credited `paid` wei from the readings pot.
    event DifficultyRead(
        uint256 indexed bucket,
        uint256 difficulty,
        uint256 readings,
        address indexed reader,
        uint256 paid
    );
    /// @notice `from` added `amount` wei to the readings pot.
    event ReadingsFunded(address indexed from, uint256 amount);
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
    error IndexNotReady(uint256 readings, uint256 required);
    error SizeTooSmall();
    error NotionalTooSmall(uint256 notional, uint256 minimum);
    error OpenInterestCap();
    error InsufficientMargin(uint256 provided, uint256 required);
    error UnknownPosition(uint256 id);
    error NotPositionOwner();
    error NotLiquidatable(int256 equity, uint256 maintenanceMargin);
    error SidePotTooSmall(uint256 pot, uint256 required);
    error NotActive(uint256 id);
    error CloseAlreadyRequested(uint256 id);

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
            p.noticeBlocks == 0 ||
            p.noticeBlocks > 1e6 ||
            p.readingBlocks == 0 ||
            p.minReadings == 0 ||
            p.minReadings > p.windowReadings ||
            p.windowReadings > MAX_WINDOW_READINGS ||
            p.readingBlocks > p.noticeBlocks ||
            p.readingBlocks * p.windowReadings > p.noticeBlocks ||
            p.fundingIntervalBlocks == 0 ||
            p.fundingIntervalBlocks > 1e6 ||
            p.maintenanceMarginRatio == 0 ||
            p.maintenanceMarginRatio > WAD ||
            p.initialMarginRatio <= p.maintenanceMarginRatio ||
            p.initialMarginRatio > 100 * WAD ||
            p.closeoutMarginRatio >= p.maintenanceMarginRatio ||
            p.liquidationPenaltyRatio > p.closeoutMarginRatio ||
            p.premiumScale >= WAD ||
            p.fundingK > 1000 * WAD ||
            p.fundingCap > WAD ||
            p.maxOpenInterest < MIN_SIZE ||
            p.maxOpenInterest > OPEN_INTEREST_BOUND ||
            p.executionBounty > 1 ether ||
            p.readingBounty > 1 ether
        ) revert InvalidParams();

        ERA_LENGTH = p.eraLength;
        UNIT_HASHRATE = p.unitHashrate;
        NOTICE_BLOCKS = p.noticeBlocks;
        READING_BLOCKS = p.readingBlocks;
        WINDOW_READINGS = p.windowReadings;
        MIN_READINGS = p.minReadings;
        FUNDING_INTERVAL_BLOCKS = p.fundingIntervalBlocks;
        INITIAL_MARGIN_RATIO = p.initialMarginRatio;
        MAINTENANCE_MARGIN_RATIO = p.maintenanceMarginRatio;
        CLOSEOUT_MARGIN_RATIO = p.closeoutMarginRatio;
        LIQUIDATION_PENALTY_RATIO = p.liquidationPenaltyRatio;
        PREMIUM_SCALE = p.premiumScale;
        FUNDING_K = p.fundingK;
        FUNDING_CAP = p.fundingCap;
        MIN_NOTIONAL = p.minNotional;
        MAX_OPEN_INTEREST = p.maxOpenInterest;
        EXECUTION_BOUNTY = p.executionBounty;
        READING_BOUNTY = p.readingBounty;
        REQUEST_PRICE = p.executionBounty + p.readingBounty * (p.noticeBlocks / p.readingBlocks + p.windowReadings);

        // On a proof-of-stake chain the DIFFICULTY opcode returns a random 256-bit value and the
        // index would be meaningless. Refuse to deploy there.
        uint256 difficulty = _difficulty();
        if (difficulty == 0 || difficulty > type(uint128).max) revert NotProofOfWork();

        // The first reading. The index starts from it, and is ready when one reading is enough.
        uint256 bucket = block.number / p.readingBlocks + 1;
        uint256 inverse = Hashprice.inverse(difficulty);
        _readings[bucket % p.windowReadings] = Reading({bucket: uint64(bucket), inverse: uint192(inverse)});
        _window = Window({bucket: uint64(bucket), count: 1, sum: uint176(inverse)});
        emit DifficultyRead(bucket, difficulty, 1, address(0), 0);
        lastInverse = inverse;
        lastAccrualBlock = block.number;
        uint256 index = Hashprice.fromInverse(
            Hashprice.blockReward(block.number, p.eraLength),
            inverse,
            p.unitHashrate
        );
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

    /// @notice Reads difficulty if this is the first call in its bucket, brings the index and
    ///         funding forward to this block and executes up to `maxRequests` requests that are
    ///         due, oldest first. Anyone may call it, and the caller is credited the bounty of
    ///         each request it executes, and the reading bounty if it took the reading and the
    ///         pot holds one. While the window holds too few readings it only reads.
    /// @return index The index as of this block, or the last there was.
    /// @return executed Requests executed.
    function poke(uint256 maxRequests) external nonReentrant returns (uint256 index, uint256 executed) {
        bool ready;
        (index, ready) = _accrue();
        if (ready) executed = _advance(index, maxRequests);
    }

    /// @notice Adds `msg.value` to the caller's withdrawable balance.
    function deposit() external payable nonReentrant {
        if (msg.value == 0) revert ZeroAmount();
        _accrue();
        _credit(msg.sender, msg.value);
    }

    /// @notice Adds `msg.value` to the readings pot, to pay whoever takes the readings to come.
    ///         It is not returned. For whoever wants the index kept up when no request is
    ///         paying for it: without an index nothing can be requested, so this is the only
    ///         way to pay for the readings that bring one back.
    function fundReadings() external payable nonReentrant {
        if (msg.value == 0) revert ZeroAmount();
        _accrue();
        readingPot += msg.value;
        emit ReadingsFunded(msg.sender, msg.value);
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

    /// @notice Requests a position. It becomes active `NOTICE_BLOCKS` from now, at the index of
    ///         the block that executes the request, whatever that index is: the request cannot be
    ///         withdrawn. `margin` and the price of the request, `REQUEST_PRICE` at most, are
    ///         taken from the caller's balance;
    ///         any `msg.value` is credited to that balance first.
    /// @param isLong True to receive the index, false to pay it.
    /// @param size Hashrate units, 18 decimals.
    /// @param margin Wei to lock. At least `INITIAL_MARGIN_RATIO` of `size * index` at the index
    ///        now. The index will have moved by the time the position is active, and a position
    ///        that is then below its maintenance margin can be liquidated at once.
    /// @return id The position's id.
    function requestOpen(bool isLong, uint256 size, uint256 margin) external payable nonReentrant returns (uint256 id) {
        _credit(msg.sender, msg.value);
        uint256 index = _accrueReady();

        if (index == 0) revert IndexUnavailable();
        if (size < MIN_SIZE) revert SizeTooSmall();

        Side storage side = isLong ? _long : _short;
        if (side.openInterest + side.pending + size > MAX_OPEN_INTEREST) revert OpenInterestCap();

        uint256 notional = Math.mulDiv(size, index, WAD, Math.Rounding.Ceil);
        if (notional < MIN_NOTIONAL) revert NotionalTooSmall(notional, MIN_NOTIONAL);
        uint256 required = Math.mulDiv(notional, INITIAL_MARGIN_RATIO, WAD, Math.Rounding.Ceil);
        if (margin < required) revert InsufficientMargin(margin, required);

        _debit(msg.sender, margin + EXECUTION_BOUNTY + _fillReadingPot());
        side.pending += size;
        pendingMargin += margin;

        id = nextPositionId++;
        uint256 activeFromBlock = block.number + NOTICE_BLOCKS;
        _positions[id] = Position({
            owner: msg.sender,
            isLong: isLong,
            active: false,
            listIndex: uint64(_ids.length),
            size: size.toUint128(),
            margin: margin.toUint128(),
            entryAcc: 0,
            activeFromBlock: uint64(activeFromBlock),
            closeFromBlock: 0
        });
        _ids.push(id);
        _requests.push(Request({positionId: uint64(id), executableFromBlock: uint64(activeFromBlock), isClose: false}));

        emit PositionRequested(id, msg.sender, isLong, size, margin, activeFromBlock);
    }

    /// @notice Requests the close of the caller's active position. It is closed `NOTICE_BLOCKS`
    ///         from now, at the index of the block that executes the request, and what it is then
    ///         worth is credited to the caller's balance. The request cannot be withdrawn, and the
    ///         position keeps its exposure until then. The price of the request is taken from the
    ///         caller's balance; any `msg.value` is credited to that balance first.
    function requestClose(uint256 positionId) external payable nonReentrant {
        _credit(msg.sender, msg.value);
        _accrueAndAdvance();

        Position storage p = _position(positionId);
        if (p.owner != msg.sender) revert NotPositionOwner();
        if (!p.active) revert NotActive(positionId);
        if (p.closeFromBlock != 0) revert CloseAlreadyRequested(positionId);

        _debit(msg.sender, EXECUTION_BOUNTY + _fillReadingPot());
        _queueClose(positionId, p);
    }

    /// @notice Moves `amount` from the caller's balance into a position's margin, active or not.
    ///         Any `msg.value` is credited to that balance first.
    function addMargin(uint256 positionId, uint256 amount) external payable nonReentrant {
        _credit(msg.sender, msg.value);
        if (amount == 0) revert ZeroAmount();
        _accrueAndAdvance();
        Position storage p = _position(positionId);
        if (p.owner != msg.sender) revert NotPositionOwner();

        _debit(msg.sender, amount);
        p.margin = (uint256(p.margin) + amount).toUint128();
        if (p.active) {
            (p.isLong ? _long : _short).pot += amount;
        } else {
            pendingMargin += amount;
        }
        emit MarginAdded(positionId, amount);
    }

    /// @notice Moves `amount` of an active position's margin back to the caller's balance. The
    ///         position must still meet the initial margin ratio at the current index afterwards.
    function removeMargin(uint256 positionId, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 index = _accrueReady();
        Position storage p = _position(positionId);
        if (p.owner != msg.sender) revert NotPositionOwner();
        if (!p.active) revert NotActive(positionId);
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

    /// @notice Liquidates an active position whose equity is below its maintenance margin. Anyone
    ///         may call it and is credited the bounty.
    ///
    ///         Above the close-out margin the position is not removed. Notice is given for it:
    ///         the bounty and the price of the request come out of the position, and it is
    ///         closed `noticeBlocks` later like any other, exposed until then. The bounty is the
    ///         penalty or what the position holds above its close-out margin, whichever is less,
    ///         so that giving notice never makes a position removable. A position that is
    ///         already closing has had its notice and cannot be charged for another.
    ///
    ///         Below the close-out margin the position is removed at once. The bounty comes out
    ///         of what it is worth and the rest goes to its owner. What the position cannot pay
    ///         of the bounty comes from its side's pot while the pot holds anything, so that a
    ///         position with nothing left is still worth removing.
    /// @return bounty Wei credited to the caller.
    function liquidate(uint256 positionId) external nonReentrant returns (uint256 bounty) {
        uint256 index = _accrueReady();
        Position storage p = _position(positionId);
        if (!p.active) revert NotActive(positionId);
        Side storage side = p.isLong ? _long : _short;

        uint256 notional = Math.mulDiv(p.size, index, WAD);
        int256 current = _equity(p, side.acc);
        (uint256 maintenance, bool closeout, uint256 spare) = _liquidation(
            current,
            notional,
            side.pot,
            p.closeFromBlock != 0
        );
        if (current >= int256(maintenance)) revert NotLiquidatable(current, maintenance);
        uint256 penalty = Math.mulDiv(notional, LIQUIDATION_PENALTY_RATIO, WAD);

        if (closeout) return _remove(positionId, p, penalty, index);

        if (p.closeFromBlock != 0) revert CloseAlreadyRequested(positionId);
        bounty = Math.min(penalty, spare);
        // The position's gains and losses so far become its margin, less what it pays.
        // It pays for its request like any other: at most `REQUEST_PRICE`, which is what
        // `spare` has left room for.
        uint256 price = EXECUTION_BOUNTY + _fillReadingPot();
        p.margin = (uint256(current) - bounty - price).toUint128();
        p.entryAcc = side.acc;
        side.pot -= bounty + price;
        _queueClose(positionId, p);
        _credit(msg.sender, bounty);
        emit LiquidationNotice(positionId, p.owner, msg.sender, current, bounty, index);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice The hashprice index as of this block, in wei per unit of hashrate per day.
    /// @dev While the window holds fewer than `MIN_READINGS` readings there is no index, and this
    ///      and every other view report the market at the last index there was, taken at this
    ///      block's reward. `getMarket` returns `ready`, which says whether there is one now.
    function getIndex() external view returns (uint256) {
        return _computeAccrual().index;
    }

    /// @notice The synthetic mark: the index plus the skew premium.
    function getMark() external view returns (uint256) {
        return _mark(_computeAccrual().index);
    }

    /// @notice Funding rate per interval, 18 decimals. Positive: longs pay shorts.
    /// @dev At the open interest in storage: requests that are due and not yet executed are not
    ///      counted. See `getMarket`.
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
        _position(positionId);
        return _view(positionId, _computeAccrual()).equity;
    }

    /// @notice A position with its equity, close value and liquidation status as of this block.
    /// @dev Accrual is brought forward to this block; the queue is not. While `dueRequests()` is
    ///      not zero the next call that touches the market executes some of them first, and the
    ///      position's exposed size, and with it what it gains and pays from then on, can change.
    ///      While there is no index the figures are those at the last one, taken at this
    ///      block's reward, and nothing is `liquidatable`.
    function previewPosition(uint256 positionId) external view returns (PositionView memory) {
        _position(positionId);
        return _view(positionId, _computeAccrual());
    }

    /// @notice Number of positions, active or waiting out their notice.
    function positionCount() external view returns (uint256) {
        return _ids.length;
    }

    /// @notice A page of positions, in list order. The order changes when positions close.
    function getPositions(uint256 offset, uint256 limit) external view returns (PositionView[] memory page) {
        uint256 total = _ids.length;
        if (offset >= total) return new PositionView[](0);
        uint256 count = Math.min(limit, total - offset);
        Accrual memory a = _computeAccrual();
        page = new PositionView[](count);
        for (uint256 i = 0; i < count; ++i) {
            page[i] = _view(_ids[offset + i], a);
        }
    }

    /// @notice Number of requests not yet executed.
    function queuedRequests() public view returns (uint256) {
        return _requests.length - nextRequest;
    }

    /// @notice Number of queued requests that are due as of this block: what `poke` would execute
    ///         and be paid for. A transaction is mined in a later block and may find more.
    /// @dev Counted by the notice alone. While there is no index none of them is executed.
    function dueRequests() public view returns (uint256) {
        uint256 first = nextRequest;
        uint256 low = first;
        uint256 high = _requests.length;
        // Requests fall due in the order they were made, so those that are due come first.
        while (low < high) {
            uint256 mid = (low + high) / 2;
            if (_requests[mid].executableFromBlock <= block.number) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        return low - first;
    }

    /// @notice A page of the requests not yet executed, oldest first. A request whose
    ///         `executableFromBlock` is not above the current block is due: `poke` executes it.
    function getRequests(uint256 offset, uint256 limit) external view returns (Request[] memory page) {
        uint256 total = queuedRequests();
        if (offset >= total) return new Request[](0);
        uint256 count = Math.min(limit, total - offset);
        uint256 first = nextRequest + offset;
        page = new Request[](count);
        for (uint256 i = 0; i < count; ++i) {
            page[i] = _requests[first + i];
        }
    }

    /// @notice Market state as of this block.
    /// @dev Accrual is brought forward to this block; the queue is not. Open interest, skew, mark
    ///      and funding rate are those before the `dueRequests` reported here are executed.
    function getMarket() external view returns (MarketView memory m) {
        Accrual memory a = _computeAccrual();
        uint256 longOi = _long.openInterest;
        uint256 shortOi = _short.openInterest;
        m.blockNumber = block.number;
        m.index = a.index;
        m.mark = _mark(a.index);
        m.fundingRate = _fundingRate(longOi, shortOi);
        m.skew = _skew(longOi, shortOi);
        m.difficulty = a.difficulty;
        m.spotIndex = Hashprice.fromInverse(
            Hashprice.blockReward(block.number, ERA_LENGTH),
            Hashprice.inverse(a.difficulty),
            UNIT_HASHRATE
        );
        m.readings = a.window.count;
        m.ready = a.ready;
        m.blockReward = Hashprice.blockReward(block.number, ERA_LENGTH);
        m.longOpenInterest = longOi;
        m.shortOpenInterest = shortOi;
        m.longPending = _long.pending;
        m.shortPending = _short.pending;
        m.longPot = a.longPot;
        m.shortPot = a.shortPot;
        m.pendingMargin = pendingMargin;
        m.totalMarginBalance = totalMarginBalance;
        m.readingPot = readingPot;
        if (a.read) m.readingDue = Math.min(READING_BOUNTY, readingPot);
        uint256 full = REQUEST_PRICE - EXECUTION_BOUNTY;
        uint256 left = readingPot - m.readingDue;
        m.requestPrice = EXECUTION_BOUNTY + (left < full ? full - left : 0);
        m.positionCount = _ids.length;
        m.queuedRequests = queuedRequests();
        m.dueRequests = dueRequests();
        if (m.queuedRequests != 0) m.nextExecutableFromBlock = _requests[nextRequest].executableFromBlock;
        m.lastAccrualBlock = lastAccrualBlock;
    }

    /// @notice The deployment parameters.
    function getParams() external view returns (Params memory) {
        return
            Params({
                eraLength: ERA_LENGTH,
                unitHashrate: UNIT_HASHRATE,
                noticeBlocks: NOTICE_BLOCKS,
                readingBlocks: READING_BLOCKS,
                windowReadings: WINDOW_READINGS,
                minReadings: MIN_READINGS,
                fundingIntervalBlocks: FUNDING_INTERVAL_BLOCKS,
                initialMarginRatio: INITIAL_MARGIN_RATIO,
                maintenanceMarginRatio: MAINTENANCE_MARGIN_RATIO,
                closeoutMarginRatio: CLOSEOUT_MARGIN_RATIO,
                liquidationPenaltyRatio: LIQUIDATION_PENALTY_RATIO,
                premiumScale: PREMIUM_SCALE,
                fundingK: FUNDING_K,
                fundingCap: FUNDING_CAP,
                minNotional: MIN_NOTIONAL,
                maxOpenInterest: MAX_OPEN_INTEREST,
                executionBounty: EXECUTION_BOUNTY,
                readingBounty: READING_BOUNTY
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

    /// @dev Brings the market forward and executes the requests an ordinary call executes, or
    ///      reverts if there is no index to do it at.
    function _accrueReady() internal returns (uint256 index) {
        bool ready;
        (index, ready) = _accrue();
        if (!ready) revert IndexNotReady(_window.count, MIN_READINGS);
        _advance(index, REQUESTS_PER_CALL);
    }

    /// @dev Fills the readings pot to what a request has to leave in it, a bounty for each bucket
    ///      of a notice and of one window more, and returns what that took.
    function _fillReadingPot() internal returns (uint256 fee) {
        uint256 full = REQUEST_PRICE - EXECUTION_BOUNTY;
        uint256 pot = readingPot;
        if (pot < full) {
            fee = full - pot;
            readingPot = full;
        }
    }

    /// @dev The same for a call that needs no index: without one it executes nothing.
    function _accrueAndAdvance() internal {
        (uint256 index, bool ready) = _accrue();
        if (ready) _advance(index, REQUESTS_PER_CALL);
    }

    /// @dev Takes this bucket's reading if it has none, and brings the market forward to this
    ///      block if the window holds enough readings. Writes the result.
    /// @return index The index as of this block, or the last there was.
    /// @return ready Whether there is an index as of this block.
    function _accrue() internal returns (uint256, bool) {
        if (block.number == lastAccrualBlock) return (lastIndex, _window.count >= MIN_READINGS);

        Accrual memory a = _computeAccrual();
        if (a.window.bucket != _window.bucket) {
            _window = a.window;
            if (a.read) {
                _readings[a.window.bucket % WINDOW_READINGS] = Reading({
                    bucket: a.window.bucket,
                    inverse: uint192(Hashprice.inverse(a.difficulty))
                });
                // The reading is paid for whether or not there is an index yet: readings are
                // what brings one back.
                uint256 paid = Math.min(READING_BOUNTY, readingPot);
                if (paid != 0) {
                    readingPot -= paid;
                    _credit(msg.sender, paid);
                }
                emit DifficultyRead(a.window.bucket, a.difficulty, a.window.count, msg.sender, paid);
            }
        }
        if (!a.ready) return (a.index, false);
        lastInverse = a.inverse;
        lastIndex = a.index;
        lastAccrualBlock = block.number;
        if (a.netToLongs != 0) {
            _long.acc = a.longAcc;
            _long.pot = a.longPot;
            _short.acc = a.shortAcc;
            _short.pot = a.shortPot;
        }
        emit Accrued(block.number, a.index, a.difficulty, a.netToLongs, a.capped);
        return (a.index, true);
    }

    /// @dev The window as of this block: readings that have left it dropped, and this block's
    ///      difficulty added if its bucket has no reading. A block with no difficulty adds none.
    function _read(uint256 difficulty) internal view returns (Window memory w, bool read) {
        w = _window;
        uint256 bucket = block.number / READING_BLOCKS + 1;
        uint256 last = w.bucket;
        if (bucket == last) return (w, false);

        uint256 size = WINDOW_READINGS;
        if (bucket - last >= size) {
            w.count = 0;
            w.sum = 0;
        } else {
            // Bucket `b` takes the slot of bucket `b - size`, the one that leaves as `b` begins.
            for (uint256 b = last + 1; b <= bucket; ++b) {
                Reading memory r = _readings[b % size];
                if (r.bucket != 0 && r.bucket + size == b) {
                    w.sum -= uint176(r.inverse);
                    --w.count;
                }
            }
        }
        w.bucket = uint64(bucket);
        if (difficulty == 0) return (w, false);
        w.sum += uint176(Hashprice.inverse(difficulty));
        ++w.count;
        read = true;
    }

    /// @dev The market as of this block, from stored state. Nothing here can revert for any state
    ///      the contract can reach, because a revert would freeze every position.
    function _computeAccrual() internal view returns (Accrual memory a) {
        a.longAcc = _long.acc;
        a.shortAcc = _short.acc;
        a.longPot = _long.pot;
        a.shortPot = _short.pot;

        a.index = lastIndex;
        a.inverse = lastInverse;
        a.difficulty = _difficulty();
        uint256 elapsed = block.number - lastAccrualBlock;
        if (elapsed == 0) {
            a.window = _window;
            a.ready = a.window.count >= MIN_READINGS;
            return a;
        }

        (a.window, a.read) = _read(a.difficulty);
        uint256 reward = Hashprice.blockReward(block.number, ERA_LENGTH);
        if (a.window.count < MIN_READINGS) {
            // Without enough readings there is no index, and the market stays where it was. What
            // is reported is the last index at this block's reward, which is what the next
            // accrual will measure from: within an era, `lastIndex`.
            a.index = Hashprice.fromInverse(reward, a.inverse, UNIT_HASHRATE);
            return a;
        }
        a.ready = true;

        uint256 previous = a.inverse;
        a.inverse = (uint256(a.window.sum) + a.window.count / 2) / a.window.count;
        a.index = Hashprice.fromInverse(reward, a.inverse, UNIT_HASHRATE);

        uint256 longOi = _long.openInterest;
        uint256 shortOi = _short.openInterest;
        uint256 matched = Math.min(longOi, shortOi);
        if (matched == 0) return a;

        // Profit and loss on the matched size. Positive: longs gain. The earlier index is taken at
        // this block's reward, so that a change of era between the two moves nothing: within an
        // era this is `lastIndex`.
        uint256 prev = Hashprice.fromInverse(reward, previous, UNIT_HASHRATE);
        int256 owed =
            a.index >= prev
                ? int256(Math.mulDiv(matched, a.index - prev, WAD))
                : -int256(Math.mulDiv(matched, prev - a.index, WAD));

        // Funding on the matched size, for the blocks since the last accrual, at the index they
        // began with: the caller of this block does not choose it. A positive rate means longs
        // are heavier and pay.
        int256 rate = _fundingRate(longOi, shortOi);
        if (rate > 0) {
            owed -= int256(_funding(matched, uint256(rate), elapsed, prev));
        } else if (rate < 0) {
            owed += int256(_funding(matched, uint256(-rate), elapsed, prev));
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

    /// @dev Executes up to `max` requests that are due, oldest first, at `index`, and credits the
    ///      caller their bounties. Nothing here can revert: a request that could not be executed
    ///      would hold up every request behind it.
    function _advance(uint256 index, uint256 max) internal returns (uint256 executed) {
        uint256 next = nextRequest;
        uint256 end = _requests.length;
        while (executed < max && next < end) {
            Request memory r = _requests[next];
            if (r.executableFromBlock > block.number) break;
            delete _requests[next];
            ++next;
            ++executed;
            if (r.isClose) {
                _close(r.positionId, index);
            } else {
                _activate(r.positionId, index);
            }
            emit RequestExecuted(r.positionId, r.isClose, msg.sender);
        }
        if (executed == 0) return 0;
        nextRequest = next;
        _credit(msg.sender, executed * EXECUTION_BOUNTY);
    }

    /// @dev Queues the close of an active position, a notice from now. The bounty for executing
    ///      it has been taken by the caller.
    function _queueClose(uint256 positionId, Position storage p) internal {
        uint256 closeFromBlock = block.number + NOTICE_BLOCKS;
        p.closeFromBlock = uint64(closeFromBlock);
        _requests.push(
            Request({positionId: uint64(positionId), executableFromBlock: uint64(closeFromBlock), isClose: true})
        );
        emit CloseRequested(positionId, p.owner, closeFromBlock);
    }

    /// @dev Removes a position below its close-out margin. The liquidator is paid out of what it
    ///      is worth, then out of its side's pot; its owner keeps the rest.
    function _remove(
        uint256 positionId,
        Position storage p,
        uint256 penalty,
        uint256 index
    ) internal returns (uint256 bounty) {
        address owner = p.owner;
        bool isLong = p.isLong;
        (int256 equity, uint256 paid) = _settle(positionId, p);
        bounty = Math.min(paid, penalty);
        uint256 returned = paid - bounty;
        if (bounty < penalty) bounty += _takeFromSide(positionId, isLong, penalty - bounty);

        _credit(msg.sender, bounty);
        _credit(owner, returned);
        emit PositionLiquidated(positionId, owner, msg.sender, equity, bounty, returned, index);
    }

    /// @dev Puts a requested position on its side. From here it has exposure.
    function _activate(uint256 positionId, uint256 index) internal {
        Position storage p = _positions[positionId];
        Side storage side = p.isLong ? _long : _short;
        uint256 size = p.size;
        uint256 margin = p.margin;

        side.pending -= size;
        side.openInterest += size;
        side.pot += margin;
        pendingMargin -= margin;
        p.entryAcc = side.acc;
        p.active = true;

        emit PositionOpened(positionId, p.owner, p.isLong, size, index);
    }

    /// @dev Closes a position whose notice has run out and credits its owner. A position that
    ///      was liquidated while it waited is gone already.
    function _close(uint256 positionId, uint256 index) internal {
        Position storage p = _positions[positionId];
        address owner = p.owner;
        if (owner == address(0)) return;

        (int256 equity, uint256 paid) = _settle(positionId, p);
        _credit(owner, paid);
        emit PositionClosed(positionId, owner, equity, paid, index);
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

    /// @dev The maintenance margin of a position, whether a position below it is removed at once,
    ///      and if it is not, what a notice may take from it besides the price of its request.
    ///
    ///      A position that is closing is removed when its equity is below the close-out margin.
    ///      One that is not would first be given notice, and has to pay for the request: it is
    ///      removed when it cannot do that out of what it would be paid and still be at its
    ///      close-out margin afterwards. So no position is below that margin because of a notice.
    function _liquidation(
        int256 equity,
        uint256 notional,
        uint256 pot,
        bool closing
    ) internal view returns (uint256 maintenance, bool closeout, uint256 spare) {
        maintenance = Math.mulDiv(notional, MAINTENANCE_MARGIN_RATIO, WAD);
        int256 above = equity - int256(Math.mulDiv(notional, CLOSEOUT_MARGIN_RATIO, WAD));
        if (above < 0) return (maintenance, true, 0);
        if (closing) return (maintenance, false, 0);
        uint256 most = Math.min(uint256(above), pot);
        if (most < REQUEST_PRICE) return (maintenance, true, 0);
        spare = most - REQUEST_PRICE;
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

        // Swap-remove from the position list.
        uint256 slot = p.listIndex;
        uint256 lastId = _ids[_ids.length - 1];
        if (lastId != positionId) {
            _ids[slot] = lastId;
            _positions[lastId].listIndex = uint64(slot);
        }
        _ids.pop();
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
        v.id = positionId;
        v.position = p;
        v.notional = Math.mulDiv(p.size, a.index, WAD);
        v.maintenanceMargin = Math.mulDiv(v.notional, MAINTENANCE_MARGIN_RATIO, WAD);
        if (!p.active) {
            // Not yet on a side: worth its margin, exposed to nothing.
            v.equity = int256(uint256(p.margin));
            v.closeValue = p.margin;
            return v;
        }

        bool isLong = p.isLong;
        uint256 longOi = _long.openInterest;
        uint256 shortOi = _short.openInterest;
        v.equity = _equity(p, isLong ? a.longAcc : a.shortAcc);
        v.closeValue = _closeValue(v.equity, isLong ? a.longPot : a.shortPot);
        // The position is active, so its side's open interest is at least its size.
        v.effectiveSize = Math.mulDiv(p.size, Math.min(longOi, shortOi), isLong ? longOi : shortOi);
        if (v.equity < int256(v.maintenanceMargin)) {
            (, v.closeout, ) = _liquidation(
                v.equity,
                v.notional,
                isLong ? a.longPot : a.shortPot,
                p.closeFromBlock != 0
            );
            // Notice can be given once. A position that is closing can only be removed. Neither
            // can be done while there is no index.
            v.liquidatable = a.ready && (v.closeout || p.closeFromBlock == 0);
        }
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
