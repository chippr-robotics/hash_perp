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
    /// @notice Scale of an inverse difficulty: `INVERSE_ONE / difficulty`.
    uint256 internal constant INVERSE_ONE = 1 << 160;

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

    /// @notice One over a difficulty, scaled by `INVERSE_ONE` and rounded to the nearest.
    ///         Hashprice is proportional to it, so the mean of several of these is the mean
    ///         hashprice at one reward. Zero yields zero. At most `INVERSE_ONE`.
    function inverse(uint256 difficulty) internal pure returns (uint256) {
        return difficulty == 0 ? 0 : (INVERSE_ONE + difficulty / 2) / difficulty;
    }

    /// @notice Hashprice in wei per `unitHashrate` hashes per second, per day, from an inverse
    ///         difficulty or from the mean of several: `86400 * unitHashrate * reward / difficulty`
    ///         to the nearest wei, exactly so wherever that quotient is whole.
    /// @param reward Block reward in wei, at most 5 ether.
    /// @param inverseDifficulty As returned by `inverse`.
    /// @param unitHashrate Hashes per second in one contract unit (1e9 for GH/s), at most 1e18.
    function fromInverse(
        uint256 reward,
        uint256 inverseDifficulty,
        uint256 unitHashrate
    ) internal pure returns (uint256) {
        uint256 perHash = SECONDS_PER_DAY * unitHashrate * reward;
        uint256 whole = Math.mulDiv(perHash, inverseDifficulty, INVERSE_ONE);
        return mulmod(perHash, inverseDifficulty, INVERSE_ONE) >= INVERSE_ONE / 2 ? whole + 1 : whole;
    }
}
