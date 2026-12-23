// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title Hashprice
/// @notice Pure functions for the ETC hashprice index: the expected block subsidy, in wei, earned
///         per day by one unit of hashrate.
/// @dev A hash wins a block with probability 1/difficulty, so one hash per second earns
///      `86400 * reward / difficulty` per day. The target block time cancels out of the textbook
///      `blocksPerDay * reward / networkHashrate` form, so no block-time estimate is needed.
///      Transaction fees and uncle rewards are not readable from the EVM and are excluded.
library Hashprice {
    /// @notice ECIP-1017 era-0 block reward: 5 ETC.
    uint256 internal constant INITIAL_REWARD = 5 ether;
    /// @notice Each era multiplies the reward by 4/5.
    uint256 internal constant DISINFLATION_NUMERATOR = 4;
    uint256 internal constant DISINFLATION_DENOMINATOR = 5;
    /// @notice Last era the closed form is evaluated for; the reward is below one gwei long before.
    uint256 internal constant MAX_ERA = 110;
    uint256 internal constant SECONDS_PER_DAY = 86_400;

    /// @notice ECIP-1017 era of a block. Block 0 and blocks 1..eraLength are era 0.
    function era(uint256 blockNumber, uint256 eraLength) internal pure returns (uint256) {
        return blockNumber == 0 ? 0 : (blockNumber - 1) / eraLength;
    }

    /// @notice Base block reward (the miner's subsidy, without uncle inclusion rewards) at a height.
    /// @dev Matches the clients' `5 ETC * 4^era / 5^era` with a single truncating division.
    function blockReward(uint256 blockNumber, uint256 eraLength) internal pure returns (uint256) {
        uint256 e = era(blockNumber, eraLength);
        if (e > MAX_ERA) return 0;
        return Math.mulDiv(INITIAL_REWARD, DISINFLATION_NUMERATOR ** e, DISINFLATION_DENOMINATOR ** e);
    }

    /// @notice Hashprice in wei per `unitHashrate` hashes per second, per day.
    /// @param reward Block reward in wei.
    /// @param difficulty Network difficulty (expected hashes per block). Zero yields zero.
    /// @param unitHashrate Hashes per second in one contract unit (1e9 for GH/s, 1e6 for MH/s).
    function index(uint256 reward, uint256 difficulty, uint256 unitHashrate) internal pure returns (uint256) {
        if (difficulty == 0) return 0;
        return Math.mulDiv(SECONDS_PER_DAY * unitHashrate, reward, difficulty);
    }
}
