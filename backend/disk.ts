// Whether the disk has room for more games. Once a disk is full no move can
// be saved, at any table, so new games pause while there is still room for
// the games under way. It doesn't matter what filled the disk: games, logs
// or backups.

import { statfsSync } from 'node:fs';

/** Bytes this process may still write to the disk that holds `directory`. */
export function freeSpace(directory: string): number {
  const disk = statfsSync(directory);
  return disk.bavail * disk.bsize;
}

/**
 * Closes when fewer than `minFree` bytes are left, and opens again only once
 * there is a tenth more than that, so that it doesn't flick on and off around
 * one number. `free` says how many bytes are left.
 */
export class DiskGate {
  private readonly minFree: number;
  private readonly free: () => number;
  private isOpen = true;

  constructor(minFree: number, free: () => number) {
    this.minFree = minFree;
    this.free = free;
  }

  /** Looks at the disk. Call it now and then: `open` is what the last look found. */
  check(): void {
    const free = this.free();
    const open = free >= (this.isOpen ? this.minFree : this.minFree * 1.1);
    if (open === this.isOpen) return;
    this.isOpen = open;
    const left = `${Math.floor(free / 2 ** 20)} MB of disk left`;
    if (open) console.log(`New games are no longer paused: ${left}`);
    else console.warn(`New games are paused: ${left}, less than MIN_FREE_DISK_MB`);
  }

  get open(): boolean {
    return this.isOpen;
  }
}
