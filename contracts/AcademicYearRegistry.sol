// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

contract AcademicYearRegistry is Ownable {
    struct Year {
        uint64 startsAt;
        uint64 endsAt;
        bool closed;
        bool exists;
    }

    uint256 private _currentYear;
    mapping(uint256 => Year) private yearRecords;
    uint256[] private yearIds;

    event AcademicYearCreated(uint256 indexed id, uint64 startsAt, uint64 endsAt);
    event AcademicYearClosed(uint256 indexed id);

    constructor(address owner) Ownable(owner) {}

    function createYear(uint256 id, uint64 startsAt, uint64 endsAt) external onlyOwner {
        require(id != 0 && startsAt < endsAt, "Invalid year");
        require(!yearRecords[id].exists, "Year exists");

        for (uint256 i = 0; i < yearIds.length; ++i) {
            Year storage existing = yearRecords[yearIds[i]];
            require(
                startsAt >= existing.endsAt || endsAt <= existing.startsAt,
                "Overlapping year"
            );
        }
        yearRecords[id] = Year(startsAt, endsAt, false, true);
        yearIds.push(id);
        if (_currentYear == 0 || startsAt <= uint64(block.timestamp) && uint64(block.timestamp) <= endsAt) {
            _currentYear = id;
        }
        emit AcademicYearCreated(id, startsAt, endsAt);
    }

    function closeYear(uint256 id) external {
        Year storage year = yearRecords[id];
        require(year.exists, "Unknown year");
        require(!year.closed, "Already closed");
        require(msg.sender == owner() || block.timestamp >= year.endsAt, "Cannot close");
        year.closed = true;
        emit AcademicYearClosed(id);
    }

    function currentYear() external view returns (uint256) {
        Year storage year = yearRecords[_currentYear];
        require(year.exists && !year.closed && block.timestamp >= year.startsAt && block.timestamp <= year.endsAt, "No active year");
        return _currentYear;
    }

    function getYear(uint256 id) external view returns (uint64 startsAt, uint64 endsAt, bool closed) {
        Year storage year = yearRecords[id];
        require(year.exists, "Unknown year");
        return (year.startsAt, year.endsAt, year.closed);
    }

    function isActive(uint256 id) external view returns (bool) {
        Year storage year = yearRecords[id];
        return year.exists && !year.closed && block.timestamp >= year.startsAt && block.timestamp <= year.endsAt;
    }
}
