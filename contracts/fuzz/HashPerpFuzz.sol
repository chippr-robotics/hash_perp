// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {HashPerp} from "../HashPerp.sol";
import {HashPerpHarness} from "../test/HashPerpHarness.sol";

/// @notice One market participant. Forwards calls to the market so each actor has its own address.
contract FuzzActor {
    address internal immutable OWNER;
    HashPerp internal immutable PERP;

    constructor(HashPerp perp) {
        OWNER = msg.sender;
        PERP = perp;
    }

    function forward(bytes calldata data, uint256 value) external payable returns (bool ok, bytes memory result) {
        require(msg.sender == OWNER, "not owner");
        // slither-disable-next-line low-level-calls
        (ok, result) = address(PERP).call{value: value}(data);
    }

    receive() external payable {}
}

/// @title HashPerpFuzz
/// @notice Stateful fuzzing harness for Medusa (and Echidna). The fuzzer calls the handler functions
///         in random sequences from random blocks; the `property_` functions must hold after every
///         call, and no handler may hit an `assert`.
/// @dev Deployed with a large balance (see medusa.json) which it hands to the actors as needed.
contract HashPerpFuzz {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant ACTORS = 4;
    uint256 internal constant MIN_DIFFICULTY = 1e9;
    uint256 internal constant MAX_DIFFICULTY = 1e22;
    uint256 internal constant BOUNTY = 1e15;
    uint256 internal constant READING = 2e13;
    /// @dev What a request leaves in the readings pot, a reading for each of the 12 buckets of its
    ///      notice and the 6 of a window, and the most it costs: that and its execution.
    uint256 internal constant FULL_POT = 18 * READING;
    uint256 internal constant PRICE = BOUNTY + FULL_POT;

    HashPerpHarness public immutable PERP;
    FuzzActor[ACTORS] internal _actors;
    uint256 internal _difficulty = 2_000_000_000_000_000;

    constructor() payable {
        // Leveraged parameters: thin margins reach bad debt, mutualisation and pot caps far more
        // often than the conservative deployment shape does.
        PERP = new HashPerpHarness(
            HashPerp.Params({
                eraLength: 5_000_000,
                unitHashrate: 1e9,
                // Well under the fuzzer's largest gap between blocks, so that requests fall due.
                noticeBlocks: 250,
                // A window of 120 blocks that needs half its buckets read. The fuzzer moves up to
                // 60 blocks between calls (medusa.json), so the index is usually there, is
                // missing at the start of every sequence, and goes missing after a few long gaps.
                readingBlocks: 20,
                windowReadings: 6,
                minReadings: 3,
                fundingIntervalBlocks: 50,
                initialMarginRatio: 0.2e18,
                maintenanceMarginRatio: 0.1e18,
                closeoutMarginRatio: 0.04e18,
                liquidationPenaltyRatio: 0.02e18,
                premiumScale: 0.1e18,
                fundingK: 0.5e18,
                fundingCap: 0.05e18,
                minNotional: 1e12,
                maxOpenInterest: 1e30,
                executionBounty: BOUNTY,
                readingBounty: READING
            })
        );
        assert(PERP.REQUEST_PRICE() == PRICE);
        for (uint256 i = 0; i < ACTORS; ++i) {
            _actors[i] = new FuzzActor(PERP);
        }
    }

    receive() external payable {}

    // ---------------------------------------------------------------------------------------------
    // Handlers
    // ---------------------------------------------------------------------------------------------

    function deposit(uint8 actorSeed, uint96 amount) external {
        FuzzActor actor = _actor(actorSeed);
        uint256 value = _bound(amount, 1, 1_000 ether);
        uint256 before = PERP.marginBalance(address(actor));
        uint256 reading = _readingDue();
        (bool ok, ) = actor.forward{value: value}(abi.encodeCall(HashPerp.deposit, ()), value);
        assert(ok);
        // Whoever makes the first call in a bucket is paid for the reading, whatever the call.
        assert(PERP.marginBalance(address(actor)) == before + value + reading);
    }

    function fundReadings(uint8 actorSeed, uint64 amount) external {
        FuzzActor actor = _actor(actorSeed);
        // Any amount, so that the pot can end on part of a bounty.
        uint256 value = _bound(amount, 1, 100 * READING);
        uint256 before = PERP.marginBalance(address(actor));
        uint256 reading = _readingDue();
        uint256 pot = PERP.readingPot();
        (bool ok, ) = actor.forward{value: value}(abi.encodeCall(HashPerp.fundReadings, ()), value);
        assert(ok);
        // The caller is paid for the reading like any other, and all it sent is in the pot.
        assert(PERP.marginBalance(address(actor)) == before + reading);
        assert(PERP.readingPot() == pot - reading + value);
    }

    function withdraw(uint8 actorSeed, uint256 amount) external {
        FuzzActor actor = _actor(actorSeed);
        uint256 balance = PERP.marginBalance(address(actor));
        if (balance == 0) return;
        uint256 value = _bound(amount, 1, balance);
        uint256 held = address(actor).balance;
        uint256 reading = _readingDue();
        (bool ok, ) = actor.forward(abi.encodeCall(HashPerp.withdraw, (value)), 0);
        // A withdrawal within the balance always succeeds and pays exactly that much.
        assert(ok);
        assert(address(actor).balance == held + value);
        assert(PERP.marginBalance(address(actor)) == balance - value + reading);
    }

    function request(uint8 actorSeed, bool isLong, uint256 notionalSeed, uint256 marginSeed) external {
        uint256 index = PERP.getIndex();
        if (index == 0) return;
        if (!_ready()) {
            // Without an index nothing can be requested, whatever is sent with the request.
            (bool ok, ) = _actor(actorSeed).forward{value: 1 ether}(
                abi.encodeCall(HashPerp.requestOpen, (isLong, WAD, 1 ether - PRICE)),
                1 ether
            );
            assert(!ok);
            return;
        }
        // One request in four is small enough for the price of a request to matter beside it.
        uint256 notional =
            notionalSeed % 4 == 0
                ? _bound(notionalSeed, 0.001 ether, 0.1 ether)
                : _bound(notionalSeed, 0.001 ether, 50 ether);
        uint256 size = (notional * WAD) / index;
        if (size < PERP.MIN_SIZE()) return;
        // 100% to 500% of the initial requirement, plus a wei for rounding.
        uint256 margin = (((size * index) / WAD + 1) * PERP.INITIAL_MARGIN_RATIO()) / WAD + 1;
        margin = (margin * _bound(marginSeed, 100, 500)) / 100;
        _request(_actor(actorSeed), isLong, size, margin);
    }

    function _request(FuzzActor actor, bool isLong, uint256 size, uint256 margin) internal {
        uint256 id = PERP.nextPositionId();
        uint256 pendingBefore = PERP.pendingMargin();
        uint256 due = PERP.dueRequests();
        uint256 executed = due < PERP.REQUESTS_PER_CALL() ? due : PERP.REQUESTS_PER_CALL();
        // What the queue should hold and the actor should at least have afterwards.
        uint256 queued = PERP.queuedRequests() - executed + 1;
        uint256 balance = PERP.marginBalance(address(actor)) + executed * BOUNTY + _readingDue();
        uint256 pot = PERP.readingPot() - _readingDue();
        (bool ok, ) = actor.forward{value: margin + PRICE}(
            abi.encodeCall(HashPerp.requestOpen, (isLong, size, margin)),
            margin + PRICE
        );
        // The index cannot move between the caller's view and the call: both run in this block.
        // A fully margined request inside the caps must succeed.
        assert(ok);
        HashPerp.Position memory p = PERP.getPosition(id);
        assert(!p.active && p.owner == address(actor) && p.size == size && p.margin == margin);
        assert(p.activeFromBlock == block.number + PERP.NOTICE_BLOCKS());
        // The call executed what was due, up to its limit, and was paid for it. A close among
        // them may have paid the actor as well.
        assert(PERP.queuedRequests() == queued);
        assert(PERP.marginBalance(address(actor)) >= balance);
        // The request left the pot full, and paid no more than it took to fill it.
        assert(PERP.readingPot() == (pot < FULL_POT ? FULL_POT : pot));
        // Nothing but the request added to the margin that is waiting.
        assert(PERP.pendingMargin() <= pendingBefore + margin);
    }

    function requestClose(uint256 positionSeed, bool flush) external {
        // With the queue emptied first, the outcome is known exactly. Without, the call executes
        // up to two requests on its way, as it would on a chain.
        if (flush) PERP.poke(type(uint256).max);
        (bool found, HashPerp.PositionView memory v) = _pick(positionSeed);
        if (!found) return;
        uint256 queuedBefore = PERP.queuedRequests();
        (bool ok, ) = FuzzActor(payable(v.position.owner)).forward{value: PRICE}(
            abi.encodeCall(HashPerp.requestClose, (v.id)),
            PRICE
        );
        if (flush) {
            // An owner can always ask to close an active position, once.
            assert(ok == (v.position.active && v.position.closeFromBlock == 0));
            if (ok) assert(PERP.queuedRequests() == queuedBefore + 1);
        }
        if (ok) {
            HashPerp.Position memory p = PERP.getPosition(v.id);
            // Still there, still exposed, and due a notice from now.
            assert(p.active && p.closeFromBlock == block.number + PERP.NOTICE_BLOCKS());
        }
    }

    /// @dev Executes the oldest request, if it is due, and checks what it did.
    function executeNext() external {
        if (PERP.dueRequests() == 0) return;
        if (!_ready()) {
            // Nothing is executed without an index, and nobody is paid for trying.
            uint256 queued = PERP.queuedRequests();
            uint256 held = PERP.marginBalance(address(this)) + _readingDue();
            (, uint256 executed) = PERP.poke(1);
            assert(executed == 0 && PERP.queuedRequests() == queued);
            // A reading is paid for with or without an index; an execution is not made.
            assert(PERP.marginBalance(address(this)) == held);
            return;
        }
        HashPerp.Request memory r = PERP.getRequests(0, 1)[0];
        uint256 keeperBefore = PERP.marginBalance(address(this)) + _readingDue();
        if (!r.isClose) {
            HashPerp.PositionView memory v = PERP.previewPosition(r.positionId);
            HashPerp.MarketView memory m = PERP.getMarket();
            PERP.poke(1);
            HashPerp.PositionView memory opened = PERP.previewPosition(r.positionId);
            // Active with its margin, no more and no less, and the side has grown by its size.
            assert(opened.position.active && opened.equity == int256(uint256(v.position.margin)));
            HashPerp.MarketView memory after_ = PERP.getMarket();
            assert(after_.pendingMargin == m.pendingMargin - v.position.margin);
            if (v.position.isLong) {
                assert(after_.longOpenInterest == m.longOpenInterest + v.position.size);
                assert(after_.longPot == m.longPot + v.position.margin);
            } else {
                assert(after_.shortOpenInterest == m.shortOpenInterest + v.position.size);
                assert(after_.shortPot == m.shortPot + v.position.margin);
            }
        } else {
            // A position liquidated while its close waited is gone; the request is cleared.
            try PERP.previewPosition(r.positionId) returns (HashPerp.PositionView memory v) {
                uint256 ownerBefore = PERP.marginBalance(v.position.owner);
                uint256 count = PERP.positionCount();
                PERP.poke(1);
                // The owner is paid the value previewed in this block, and the position is gone.
                assert(PERP.marginBalance(v.position.owner) == ownerBefore + v.closeValue);
                assert(PERP.positionCount() == count - 1);
            } catch {
                PERP.poke(1);
            }
        }
        assert(PERP.marginBalance(address(this)) == keeperBefore + BOUNTY);
    }

    function addMargin(uint256 positionSeed, uint96 amount) external {
        PERP.poke(type(uint256).max);
        (bool found, HashPerp.PositionView memory v) = _pick(positionSeed);
        if (!found) return;
        uint256 value = _bound(amount, 1, 100 ether);
        (bool ok, ) = FuzzActor(payable(v.position.owner)).forward{value: value}(
            abi.encodeCall(HashPerp.addMargin, (v.id, value)),
            value
        );
        // Margin can be added to any position, active or waiting.
        assert(ok);
        assert(PERP.previewEquity(v.id) == v.equity + int256(value));
    }

    function removeMargin(uint256 positionSeed, uint256 amount) external {
        PERP.poke(type(uint256).max);
        (bool found, HashPerp.PositionView memory v) = _pick(positionSeed);
        // A position that gave all it had for its notice has no margin left to take.
        if (!found || v.position.margin == 0) return;
        uint256 value = _bound(amount, 1, uint256(v.position.margin));
        bool ready = _ready();
        (bool ok, ) = FuzzActor(payable(v.position.owner)).forward(
            abi.encodeCall(HashPerp.removeMargin, (v.id, value)),
            0
        );
        if (!ready) assert(!ok);
        if (ok) {
            // Only from an active position, and whatever is taken out leaves it at or above the
            // initial requirement.
            assert(v.position.active);
            int256 required = int256((v.notional * PERP.INITIAL_MARGIN_RATIO()) / WAD);
            assert(PERP.previewEquity(v.id) >= required);
        }
    }

    function liquidate(uint8 actorSeed, uint256 positionSeed) external {
        PERP.poke(type(uint256).max);
        (bool found, HashPerp.PositionView memory v) = _pick(positionSeed);
        if (!found) return;
        _liquidate(_actor(actorSeed), v);
    }

    /// @dev As a keeper does: looks for a position it would be paid to give notice for, before
    ///      one that is to be removed, and liquidates that. A random pick seldom finds a position
    ///      between its maintenance and close-out margins.
    function liquidateFound(uint8 actorSeed) external {
        PERP.poke(type(uint256).max);
        HashPerp.PositionView[] memory views = PERP.getPositions(0, 32);
        uint256 chosen = views.length;
        for (uint256 i = 0; i < views.length; ++i) {
            if (!views[i].liquidatable) continue;
            chosen = i;
            if (!views[i].closeout) break;
        }
        if (chosen < views.length) _liquidate(_actor(actorSeed), views[chosen]);
    }

    function _liquidate(FuzzActor keeper, HashPerp.PositionView memory v) internal {
        uint256 ownerBefore = PERP.marginBalance(v.position.owner);
        uint256 keeperBefore = PERP.marginBalance(address(keeper));
        // The callers have made a call in this block already, so this one takes no reading.
        uint256 potBefore = PERP.readingPot();
        bool ready = _ready();
        (bool ok, bytes memory result) = keeper.forward(abi.encodeCall(HashPerp.liquidate, (v.id)), 0);
        // Liquidation succeeds exactly when there is an index and the view says the position is
        // liquidatable, which it never says of a position that is waiting, nor of one that has
        // had its notice and is above its close-out margin.
        assert(ok == v.liquidatable);
        if (!ready) assert(!v.liquidatable);
        if (!ok) return;
        assert(v.position.active);
        assert(v.equity < int256(v.maintenanceMargin));
        uint256 bounty = abi.decode(result, (uint256));
        uint256 penalty = (v.notional * PERP.LIQUIDATION_PENALTY_RATIO()) / WAD;
        assert(bounty <= penalty);
        if (!v.closeout) {
            _checkNotice(v, bounty, penalty, BOUNTY + (potBefore < FULL_POT ? FULL_POT - potBefore : 0));
            assert(PERP.readingPot() == (potBefore < FULL_POT ? FULL_POT : potBefore));
            // Only the liquidator is paid. The owner is paid when the close is executed.
            assert(PERP.marginBalance(address(keeper)) == keeperBefore + bounty);
            if (v.position.owner != address(keeper)) assert(PERP.marginBalance(v.position.owner) == ownerBefore);
            return;
        }
        // Removed at once. The bounty is the penalty where the position or its side's pot can
        // pay it. The position pays first and its owner keeps the rest.
        uint256 fromPosition = v.closeValue < penalty ? v.closeValue : penalty;
        uint256 returned = v.closeValue - fromPosition;
        assert(bounty >= fromPosition);
        if (v.position.owner == address(keeper)) {
            assert(PERP.marginBalance(address(keeper)) == keeperBefore + bounty + returned);
        } else {
            assert(PERP.marginBalance(address(keeper)) == keeperBefore + bounty);
            assert(PERP.marginBalance(v.position.owner) == ownerBefore + returned);
        }
    }

    /// @dev What a liquidation that gave notice must leave: the position in place and exposed,
    ///      worth what it was less the bounty and the price of its request, and due to close a
    ///      notice from now.
    function _checkNotice(HashPerp.PositionView memory v, uint256 bounty, uint256 penalty, uint256 paid) internal view {
        assert(v.position.closeFromBlock == 0);
        // The penalty, unless the position would be paid less than that after its request, or
        // would be left below its close-out margin.
        int256 line = int256((v.notional * PERP.CLOSEOUT_MARGIN_RATIO()) / WAD);
        assert(v.closeValue >= PRICE && v.equity - int256(PRICE) >= line);
        uint256 most = v.closeValue - PRICE;
        if (uint256(v.equity - line) - PRICE < most) most = uint256(v.equity - line) - PRICE;
        assert(bounty == (penalty < most ? penalty : most));
        HashPerp.PositionView memory left = PERP.previewPosition(v.id);
        assert(left.position.active && left.position.size == v.position.size);
        assert(left.position.closeFromBlock == block.number + PERP.NOTICE_BLOCKS());
        // It paid for its request what the pot was short of and no more.
        assert(paid <= PRICE && left.equity == v.equity - int256(bounty + paid));
        assert(left.effectiveSize == v.effectiveSize);
        // Notice is given once, and does not leave the position where it can be removed.
        assert(left.equity >= line);
        assert(!left.liquidatable && !left.closeout);
    }

    /// @dev Liquidates without emptying the queue first, as a keeper on a chain would.
    function liquidateBehindQueue(uint8 actorSeed, uint256 positionSeed) external {
        (bool found, HashPerp.PositionView memory v) = _pick(positionSeed);
        if (!found) return;
        bool ready = _ready();
        (bool ok, ) = _actor(actorSeed).forward(abi.encodeCall(HashPerp.liquidate, (v.id)), 0);
        // Requests executed on the way can close the position, or make one that was due active
        // below its maintenance margin. Nothing is liquidated without an index, or while it waits.
        if (ok) assert(ready && (v.position.active || v.position.activeFromBlock <= block.number));
    }

    /// @dev Moves difficulty by a factor between 0.5x and 2x, with an occasional 10x shock.
    /// @dev Moves difficulty by up to 3% either way, as a day on a chain does, so that positions
    ///      cross their lines and do not only jump over them.
    function nudgeDifficulty(uint256 seed) external {
        uint256 next = (_difficulty * _bound(seed, 970, 1030)) / 1000;
        if (next < MIN_DIFFICULTY) next = MIN_DIFFICULTY;
        if (next > MAX_DIFFICULTY) next = MAX_DIFFICULTY;
        _difficulty = next;
        PERP.setDifficulty(next);
    }

    function moveDifficulty(uint256 seed) external {
        uint256 factor = seed % 20 == 0 ? (seed % 2 == 0 ? 1000 : 10) : _bound(seed, 50, 200);
        uint256 next = (_difficulty * factor) / 100;
        if (next < MIN_DIFFICULTY) next = MIN_DIFFICULTY;
        if (next > MAX_DIFFICULTY) next = MAX_DIFFICULTY;
        _difficulty = next;
        PERP.setDifficulty(next);
    }

    function poke(uint8 max) external {
        uint256 due = PERP.dueRequests();
        uint256 before = PERP.marginBalance(address(this)) + _readingDue();
        bool ready = _ready();
        (, uint256 executed) = PERP.poke(max);
        // As many as were due, up to what the caller allowed, each paid for; none without an index.
        assert(executed == (ready ? (due < max ? due : max) : 0));
        assert(PERP.marginBalance(address(this)) == before + executed * BOUNTY);
    }

    // ---------------------------------------------------------------------------------------------
    // Properties
    // ---------------------------------------------------------------------------------------------

    /// @notice Every wei the market holds is a margin balance, sits in a pot, is the margin of a
    ///         position that is waiting, is the bounty of a request that is waiting, or is held
    ///         to pay for readings.
    function property_balance_equals_liabilities() external view returns (bool) {
        HashPerp.Side memory long = PERP.longSide();
        HashPerp.Side memory short = PERP.shortSide();
        return
            address(PERP).balance ==
            PERP.totalMarginBalance() +
                long.pot +
                short.pot +
                PERP.pendingMargin() +
                PERP.queuedRequests() * BOUNTY +
                PERP.readingPot();
    }

    /// @notice While a request is waiting out its notice, the pot holds a bounty for every bucket
    ///         from this one to the one the request falls due in that has no reading yet.
    function property_pot_pays_through_the_notice() external view returns (bool) {
        uint256 queued = PERP.queuedRequests();
        if (queued == 0) return true;
        // Notices are all of one length, so the newest request is the last to fall due.
        uint256 due = PERP.getRequests(queued - 1, 1)[0].executableFromBlock;
        if (due < block.number) return true;
        uint256 blocks = PERP.READING_BLOCKS();
        uint256 buckets = due / blocks - block.number / blocks + (PERP.unread() ? 1 : 0);
        return PERP.readingPot() >= buckets * READING;
    }

    /// @notice Accrual only moves wei between the two pots.
    function property_accrual_conserves_pots() external view returns (bool) {
        HashPerp.MarketView memory m = PERP.getMarket();
        return m.longPot + m.shortPot == PERP.longSide().pot + PERP.shortSide().pot;
    }

    /// @notice The margin balance total matches the accounts that can hold one.
    function property_margin_balances_sum() external view returns (bool) {
        uint256 sum = PERP.marginBalance(address(this));
        for (uint256 i = 0; i < ACTORS; ++i) {
            sum += PERP.marginBalance(address(_actors[i]));
        }
        return sum == PERP.totalMarginBalance();
    }

    /// @notice Open interest is the sum of the sizes of the active positions and what is waiting
    ///         the sum of the rest, a side's positions are together worth no more than its pot,
    ///         and no position can be paid more than the pot or its equity.
    function property_pots_cover_positions() external view returns (bool) {
        HashPerp.MarketView memory m = PERP.getMarket();
        HashPerp.PositionView[] memory views = PERP.getPositions(0, type(uint256).max);
        if (views.length != m.positionCount) return false;

        uint256[4] memory size; // long, short, long waiting, short waiting
        int256 longEquity;
        int256 shortEquity;
        uint256 waitingMargin;
        for (uint256 i = 0; i < views.length; ++i) {
            HashPerp.PositionView memory v = views[i];
            if (v.position.listIndex != i) return false;
            if (!v.position.active) {
                // Worth its margin, exposed to nothing, not to be liquidated.
                if (v.equity != int256(uint256(v.position.margin)) || v.effectiveSize != 0 || v.liquidatable) {
                    return false;
                }
                size[v.position.isLong ? 2 : 3] += v.position.size;
                waitingMargin += v.position.margin;
                continue;
            }
            uint256 pot = v.position.isLong ? m.longPot : m.shortPot;
            if (v.closeValue > pot) return false;
            if (v.equity <= 0 ? v.closeValue != 0 : v.closeValue > uint256(v.equity)) return false;
            if (v.effectiveSize > v.position.size) return false;
            if (v.position.isLong) {
                size[0] += v.position.size;
                longEquity += v.equity;
            } else {
                size[1] += v.position.size;
                shortEquity += v.equity;
            }
        }
        return
            size[0] == m.longOpenInterest &&
            size[1] == m.shortOpenInterest &&
            size[2] == m.longPending &&
            size[3] == m.shortPending &&
            waitingMargin == m.pendingMargin &&
            longEquity <= int256(m.longPot) &&
            shortEquity <= int256(m.shortPot);
    }

    /// @notice The queue is in the order its requests fall due, those that are due are counted,
    ///         and each position that is waiting has exactly one request to make it active.
    function property_queue_is_ordered() external view returns (bool) {
        HashPerp.Request[] memory queue = PERP.getRequests(0, type(uint256).max);
        if (queue.length != PERP.queuedRequests()) return false;
        uint256 due;
        uint256 opening;
        for (uint256 i = 0; i < queue.length; ++i) {
            if (i != 0 && queue[i].executableFromBlock < queue[i - 1].executableFromBlock) return false;
            if (queue[i].executableFromBlock > block.number + PERP.NOTICE_BLOCKS()) return false;
            if (queue[i].executableFromBlock <= block.number) ++due;
            if (!queue[i].isClose) {
                ++opening;
                HashPerp.Position memory p = PERP.getPosition(queue[i].positionId);
                if (p.active || p.activeFromBlock != queue[i].executableFromBlock) return false;
            }
        }
        if (due != PERP.dueRequests()) return false;

        uint256 waiting;
        HashPerp.PositionView[] memory views = PERP.getPositions(0, type(uint256).max);
        for (uint256 i = 0; i < views.length; ++i) {
            if (!views[i].position.active) ++waiting;
        }
        return waiting == opening;
    }

    /// @notice The window is what its slots hold: its count and sum are those of the readings whose
    ///         buckets are among the last `WINDOW_READINGS` up to the window's own.
    function property_window_matches_readings() external view returns (bool) {
        HashPerp.Window memory w = PERP.window();
        uint256 size = PERP.WINDOW_READINGS();
        uint256 count = 0;
        uint256 sum = 0;
        for (uint256 slot = 0; slot < size; ++slot) {
            HashPerp.Reading memory r = PERP.reading(slot);
            if (r.bucket == 0 || r.bucket > w.bucket || r.bucket + size <= w.bucket) continue;
            // A reading sits in the slot its bucket gives it.
            if (r.bucket % size != slot) return false;
            ++count;
            sum += r.inverse;
        }
        return count == w.count && sum == w.sum && w.bucket <= block.number / PERP.READING_BLOCKS() + 1;
    }

    /// @notice The market can always be brought forward and its whole queue executed. A revert
    ///         here would freeze every position.
    function property_poke_never_reverts() external returns (bool) {
        try PERP.poke(type(uint256).max) {
            return true;
        } catch {
            return false;
        }
    }

    /// @notice The funding rate never exceeds the cap, and the mark stays within the premium scale.
    function property_funding_and_mark_bounded() external view returns (bool) {
        HashPerp.MarketView memory m = PERP.getMarket();
        int256 cap = int256(PERP.FUNDING_CAP());
        uint256 band = (m.index * PERP.PREMIUM_SCALE()) / WAD;
        return
            m.fundingRate <= cap &&
            m.fundingRate >= -cap &&
            m.skew <= int256(WAD) &&
            m.skew >= -int256(WAD) &&
            m.mark <= m.index + band &&
            m.mark + band >= m.index;
    }

    // ---------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------

    /// @dev What a call made now would be paid for taking this bucket's reading.
    function _readingDue() internal view returns (uint256) {
        return PERP.getMarket().readingDue;
    }

    /// @dev Whether a call made now would find an index.
    function _ready() internal view returns (bool) {
        return PERP.getMarket().ready;
    }

    function _actor(uint256 seed) internal view returns (FuzzActor) {
        return _actors[seed % ACTORS];
    }

    function _pick(uint256 seed) internal view returns (bool found, HashPerp.PositionView memory v) {
        uint256 count = PERP.positionCount();
        if (count == 0) return (false, v);
        return (true, PERP.getPositions(seed % count, 1)[0]);
    }

    function _bound(uint256 value, uint256 low, uint256 high) internal pure returns (uint256) {
        return low + (value % (high - low + 1));
    }
}
