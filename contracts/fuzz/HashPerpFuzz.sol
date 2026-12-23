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
                emaWindowBlocks: 20,
                emaSampleCapBlocks: 5,
                fundingIntervalBlocks: 50,
                initialMarginRatio: 0.2e18,
                maintenanceMarginRatio: 0.1e18,
                liquidationPenaltyRatio: 0.02e18,
                premiumScale: 0.1e18,
                fundingK: 0.5e18,
                fundingCap: 0.05e18,
                minNotional: 1e12,
                feeRatio: 0.005e18,
                maxOpenInterest: 1e30
            })
        );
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
        (bool ok, ) = actor.forward{value: value}(abi.encodeCall(HashPerp.deposit, ()), value);
        assert(ok);
        assert(PERP.marginBalance(address(actor)) == before + value);
    }

    function withdraw(uint8 actorSeed, uint256 amount) external {
        FuzzActor actor = _actor(actorSeed);
        uint256 balance = PERP.marginBalance(address(actor));
        if (balance == 0) return;
        uint256 value = _bound(amount, 1, balance);
        uint256 held = address(actor).balance;
        (bool ok, ) = actor.forward(abi.encodeCall(HashPerp.withdraw, (value)), 0);
        // A withdrawal within the balance always succeeds and pays exactly that much.
        assert(ok);
        assert(address(actor).balance == held + value);
        assert(PERP.marginBalance(address(actor)) == balance - value);
    }

    function open(uint8 actorSeed, bool isLong, uint256 notionalSeed, uint256 marginSeed) external {
        uint256 index = PERP.getIndex();
        if (index == 0) return;
        uint256 size = (_bound(notionalSeed, 0.001 ether, 50 ether) * WAD) / index;
        if (size < PERP.MIN_SIZE()) return;
        // 100% to 500% of the initial requirement, plus a wei for rounding.
        uint256 required = (((size * index) / WAD + 1) * PERP.INITIAL_MARGIN_RATIO()) / WAD + 1;
        uint256 margin = (required * _bound(marginSeed, 100, 500)) / 100;
        uint256 count = PERP.openPositionCount();
        bool ok = _open(_actor(actorSeed), isLong, size, margin);
        // The index cannot move between the view above and the call: both run in this block. A
        // fully margined open inside the caps must succeed.
        assert(ok);
        assert(PERP.openPositionCount() == count + 1);
    }

    function _open(FuzzActor actor, bool isLong, uint256 size, uint256 margin) internal returns (bool ok) {
        // The fee quoted in this block is the fee charged in this block.
        (uint256 toLongs, uint256 toShorts) = PERP.previewEntryFee(isLong, size);
        uint256 fee = toLongs + toShorts;
        uint256 before = PERP.marginBalance(address(actor));
        (ok, ) = actor.forward{value: margin + fee}(
            abi.encodeCall(HashPerp.openPosition, (isLong, size, margin, 0, type(uint256).max, fee)),
            margin + fee
        );
        if (ok) assert(PERP.marginBalance(address(actor)) == before);
    }

    function close(uint256 positionSeed) external {
        (bool found, HashPerp.PositionView memory v) = _pick(positionSeed);
        if (!found) return;
        uint256 before = PERP.marginBalance(v.position.owner);
        (bool ok, bytes memory result) = FuzzActor(payable(v.position.owner)).forward(
            abi.encodeCall(HashPerp.closePosition, (v.id, v.closeValue - v.exitFee)),
            0
        );
        // An owner can always close, whatever the position is worth, and is paid the previewed
        // value less the previewed fee.
        assert(ok);
        uint256 paid = abi.decode(result, (uint256));
        assert(v.exitFee <= v.closeValue);
        assert(paid == v.closeValue - v.exitFee);
        assert(PERP.marginBalance(v.position.owner) == before + paid);
    }

    function addMargin(uint256 positionSeed, uint96 amount) external {
        (bool found, HashPerp.PositionView memory v) = _pick(positionSeed);
        if (!found) return;
        uint256 value = _bound(amount, 1, 100 ether);
        (bool ok, ) = FuzzActor(payable(v.position.owner)).forward{value: value}(
            abi.encodeCall(HashPerp.addMargin, (v.id, value)),
            value
        );
        assert(ok);
        assert(PERP.previewEquity(v.id) == v.equity + int256(value));
    }

    function removeMargin(uint256 positionSeed, uint256 amount) external {
        (bool found, HashPerp.PositionView memory v) = _pick(positionSeed);
        if (!found) return;
        uint256 value = _bound(amount, 1, uint256(v.position.margin));
        (bool ok, ) = FuzzActor(payable(v.position.owner)).forward(
            abi.encodeCall(HashPerp.removeMargin, (v.id, value)),
            0
        );
        if (ok) {
            // Whatever is taken out leaves the position at or above the initial requirement.
            int256 required = int256((v.notional * PERP.INITIAL_MARGIN_RATIO()) / WAD);
            assert(PERP.previewEquity(v.id) >= required);
        }
    }

    function liquidate(uint8 actorSeed, uint256 positionSeed) external {
        (bool found, HashPerp.PositionView memory v) = _pick(positionSeed);
        if (!found) return;
        FuzzActor keeper = _actor(actorSeed);
        uint256 ownerBefore = PERP.marginBalance(v.position.owner);
        uint256 keeperBefore = PERP.marginBalance(address(keeper));
        (bool ok, bytes memory result) = keeper.forward(abi.encodeCall(HashPerp.liquidate, (v.id)), 0);
        // Liquidation succeeds exactly when the view says the position is liquidatable.
        assert(ok == v.liquidatable);
        if (!ok) return;
        uint256 bounty = abi.decode(result, (uint256));
        // The bounty is the penalty where the position or its side's pot can pay it, and never
        // more. The position pays first, then the exit fee a close would pay as far as there is
        // anything left; its owner keeps the rest.
        uint256 penalty = (v.notional * PERP.LIQUIDATION_PENALTY_RATIO()) / WAD;
        uint256 fromPosition = v.closeValue < penalty ? v.closeValue : penalty;
        uint256 returned = v.closeValue - fromPosition;
        returned -= v.exitFee < returned ? v.exitFee : returned;
        assert(bounty <= penalty);
        assert(bounty >= fromPosition);
        if (v.position.owner == address(keeper)) {
            assert(PERP.marginBalance(address(keeper)) == keeperBefore + bounty + returned);
        } else {
            assert(PERP.marginBalance(address(keeper)) == keeperBefore + bounty);
            assert(PERP.marginBalance(v.position.owner) == ownerBefore + returned);
        }
    }

    /// @dev Moves difficulty by a factor between 0.5x and 2x, with an occasional 10x shock.
    function moveDifficulty(uint256 seed) external {
        uint256 factor = seed % 20 == 0 ? (seed % 2 == 0 ? 1000 : 10) : _bound(seed, 50, 200);
        uint256 next = (_difficulty * factor) / 100;
        if (next < MIN_DIFFICULTY) next = MIN_DIFFICULTY;
        if (next > MAX_DIFFICULTY) next = MAX_DIFFICULTY;
        _difficulty = next;
        PERP.setDifficulty(next);
    }

    function poke() external {
        PERP.poke();
    }

    // ---------------------------------------------------------------------------------------------
    // Properties
    // ---------------------------------------------------------------------------------------------

    /// @notice Every wei the market holds is a margin balance or sits in a pot.
    function property_balance_equals_liabilities() external view returns (bool) {
        HashPerp.Side memory long = PERP.longSide();
        HashPerp.Side memory short = PERP.shortSide();
        return address(PERP).balance == PERP.totalMarginBalance() + long.pot + short.pot;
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

    /// @notice Open interest is the sum of position sizes, a side's positions are together worth
    ///         no more than its pot, and no position can be paid more than the pot or its equity.
    function property_pots_cover_positions() external view returns (bool) {
        HashPerp.MarketView memory m = PERP.getMarket();
        HashPerp.PositionView[] memory views = PERP.getOpenPositions(0, type(uint256).max);
        if (views.length != m.openPositionCount) return false;

        uint256 longSize;
        uint256 shortSize;
        int256 longEquity;
        int256 shortEquity;
        for (uint256 i = 0; i < views.length; ++i) {
            HashPerp.PositionView memory v = views[i];
            if (v.position.listIndex != i) return false;
            uint256 pot = v.position.isLong ? m.longPot : m.shortPot;
            if (v.closeValue > pot) return false;
            if (v.equity <= 0 ? v.closeValue != 0 : v.closeValue > uint256(v.equity)) return false;
            if (v.effectiveSize > v.position.size) return false;
            if (v.position.isLong) {
                longSize += v.position.size;
                longEquity += v.equity;
            } else {
                shortSize += v.position.size;
                shortEquity += v.equity;
            }
        }
        return
            longSize == m.longOpenInterest &&
            shortSize == m.shortOpenInterest &&
            longEquity <= int256(m.longPot) &&
            shortEquity <= int256(m.shortPot);
    }

    /// @notice The market can always be brought forward. A revert here would freeze every position.
    function property_poke_never_reverts() external returns (bool) {
        try PERP.poke() {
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

    function _actor(uint256 seed) internal view returns (FuzzActor) {
        return _actors[seed % ACTORS];
    }

    function _pick(uint256 seed) internal view returns (bool found, HashPerp.PositionView memory v) {
        uint256 count = PERP.openPositionCount();
        if (count == 0) return (false, v);
        return (true, PERP.getOpenPositions(seed % count, 1)[0]);
    }

    function _bound(uint256 value, uint256 low, uint256 high) internal pure returns (uint256) {
        return low + (value % (high - low + 1));
    }
}
