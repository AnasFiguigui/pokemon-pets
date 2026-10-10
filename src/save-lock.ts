import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

/** An uncertain permission result is NOT proof that the owner has exited. */
export function processHasExited(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) { return false; }
    try { process.kill(pid, 0); return false; }
    catch (err) { return (err as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/** Call only while holding the new guard, which serializes legacy reclaimers. */
export function checkLegacyLock(file: string): void {
    let owner: string;
    try { owner = fs.readFileSync(file, 'utf8'); }
    catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return; }
        throw err;
    }
    if (/^\d+$/.test(owner.trim()) && processHasExited(Number(owner))) {
        fs.unlinkSync(file);
        return;
    }
    throw new Error(`A previous extension version left a save lock. Close older Pokemon Pets windows; if the lock has no valid owner, remove only ${file} after closing VS Code.`);
}

/**
 * A directory and unique owner marker avoid compare-then-unlink races:
 * reclaimers only unlink the dead owner's exact marker, and rmdir refuses
 * to remove a directory containing a replacement owner's marker.
 */
export class SaveLock {
    private readonly marker = `owner-${process.pid}-${randomUUID()}`;
    private held = false;
    constructor(private readonly directory: string) {}

    public get isHeld(): boolean { return this.held; }

    public tryAcquire(): boolean {
        if (this.held) { return true; }
        fs.mkdirSync(path.dirname(this.directory), { recursive: true });
        for (let attempt = 0; attempt < 3; attempt++) {
            try { fs.mkdirSync(this.directory); }
            catch (err) {
                if ((err as NodeJS.ErrnoException).code !== 'EEXIST') { throw err; }
                if (!this.reclaimAbandoned()) { return false; }
                continue;
            }
            try {
                const fd = fs.openSync(path.join(this.directory, this.marker), 'wx');
                fs.closeSync(fd);
                // A creator paused longer than the empty-directory grace
                // period may resume inside a replacement owner's directory.
                // Publishing a marker is not ownership until it is exclusive.
                if (fs.readdirSync(this.directory).some(entry => entry !== this.marker)) {
                    fs.unlinkSync(path.join(this.directory, this.marker));
                    return false;
                }
                this.held = true;
                return true;
            } catch (err) {
                // Ownership was never established. Do not strand our live-PID
                // marker after an I/O error: other writers cannot reclaim it.
                try { fs.unlinkSync(path.join(this.directory, this.marker)); } catch { /* preserve original error */ }
                // Never remove another owner's marker or a non-empty directory.
                try { fs.rmdirSync(this.directory); } catch { /* missing, occupied, or inaccessible */ }
                if ((err as NodeJS.ErrnoException).code === 'ENOENT') { continue; }
                throw err;
            }
        }
        return false;
    }

    private reclaimAbandoned(): boolean {
        let entries: string[];
        try { entries = fs.readdirSync(this.directory); }
        catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return true; }
            throw err;
        }
        if (entries.length === 0) {
            // A process may be between mkdir and publishing its marker. Allow
            // a generous grace period before reclaiming an interrupted mkdir.
            try {
                if (Date.now() - fs.statSync(this.directory).mtimeMs < 30_000) { return false; }
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return true; }
                throw err;
            }
        }
        for (const entry of entries) {
            const match = /^owner-(\d+)-[a-f0-9-]+$/.exec(entry);
            if (!match || !processHasExited(Number(match[1]))) { return false; }
            try { fs.unlinkSync(path.join(this.directory, entry)); }
            catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { throw err; } }
        }
        try { fs.rmdirSync(this.directory); return true; }
        catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ENOENT') { return true; }
            if (code === 'ENOTEMPTY' || code === 'EEXIST') { return false; }
            throw err;
        }
    }

    public release(): void {
        if (!this.held) { return; }
        try { fs.unlinkSync(path.join(this.directory, this.marker)); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { throw err; } }
        this.held = false;
        try { fs.rmdirSync(this.directory); }
        catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code ?? '')) { throw err; }
        }
    }
}
