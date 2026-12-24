// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {HashPerp} from "../HashPerp.sol";
import {Hashprice} from "../libraries/Hashprice.sol";

/// @notice Test double: HashPerp with a difficulty the test sets, in place of the DIFFICULTY opcode.
///         Never deployed to a live network.
contract HashPerpHarness is HashPerp {
    /// @dev The HashPerp constructor reads difficulty before this contract's storage is
    ///      initialised, so zero stands for the default.
    uint256 public constant DEFAULT_DIFFICULTY = 2_000_000_000_000_000;
    uint256 public mockDifficulty;
    bool public rawDifficulty;

    constructor(Params memory p) HashPerp(p) {}

    function setDifficulty(uint256 difficulty) external {
        mockDifficulty = difficulty;
    }

    function longSide() external view returns (Side memory) {
        return _long;
    }

    function shortSide() external view returns (Side memory) {
        return _short;
    }

    function window() external view returns (Window memory) {
        return _window;
    }

    function reading(uint256 slot) external view returns (Reading memory) {
        return _readings[slot];
    }

    /// @notice Whether a call in this block would take a reading.
    function unread() external view returns (bool) {
        return block.number / READING_BLOCKS + 1 != _window.bucket && _difficulty() != 0;
    }

    /// @notice Reports exactly `difficulty` from now on, zero included.
    function setRawDifficulty(uint256 difficulty) external {
        mockDifficulty = difficulty;
        rawDifficulty = true;
    }

    function _difficulty() internal view override returns (uint256) {
        if (rawDifficulty) return mockDifficulty;
        return mockDifficulty == 0 ? DEFAULT_DIFFICULTY : mockDifficulty;
    }
}

/// @notice Exposes the Hashprice library for unit tests.
contract HashpriceHarness {
    function era(uint256 blockNumber, uint256 eraLength) external pure returns (uint256) {
        return Hashprice.era(blockNumber, eraLength);
    }

    function blockReward(uint256 blockNumber, uint256 eraLength) external pure returns (uint256) {
        return Hashprice.blockReward(blockNumber, eraLength);
    }

    function inverse(uint256 difficulty) external pure returns (uint256) {
        return Hashprice.inverse(difficulty);
    }

    function fromInverse(
        uint256 reward,
        uint256 inverseDifficulty,
        uint256 unitHashrate
    ) external pure returns (uint256) {
        return Hashprice.fromInverse(reward, inverseDifficulty, unitHashrate);
    }
}

/// @notice A depositor whose receive hook can call back into HashPerp, or refuse payment.
contract ReentrantDepositor {
    HashPerp public immutable PERP;
    bytes public reenterWith;
    bool public refuse;
    bool public reentered;
    bool public reentrySucceeded;
    /// What the re-entrant call returned: its revert data when it failed.
    bytes public reentryResult;

    constructor(HashPerp perp) {
        PERP = perp;
    }

    /// @param reenterWith_ Calldata to send to HashPerp from the receive hook. Empty for none.
    function configure(bytes calldata reenterWith_, bool refuse_) external {
        reenterWith = reenterWith_;
        refuse = refuse_;
        reentered = false;
        reentrySucceeded = false;
        reentryResult = "";
    }

    function deposit() external payable {
        PERP.deposit{value: msg.value}();
    }

    function withdraw(uint256 amount) external {
        PERP.withdraw(amount);
    }

    receive() external payable {
        if (refuse) revert("refused");
        if (reenterWith.length != 0) {
            reentered = true;
            // slither-disable-next-line low-level-calls
            (bool ok, bytes memory result) = address(PERP).call(reenterWith);
            reentrySucceeded = ok;
            reentryResult = result;
        }
    }
}

/// @notice Forces coin into an address that would otherwise account for it as a deposit.
contract ForceSend {
    constructor(address payable target) payable {
        selfdestruct(target);
    }
}
