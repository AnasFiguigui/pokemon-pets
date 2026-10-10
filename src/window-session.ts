import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SaveLock, processHasExited } from './save-lock';
import { log } from './log';

interface SessionCallbacks {
    focused?(): boolean;
    acquired(): void;
    /** Flush before handing over; retain ownership if persistence failed. */
    releasing(): boolean;
    following(): void;
    error(err: unknown): void;
}

/** One game simulation/writer per storage folder, with foreground handoff. */
export class WindowSession {
    private readonly id = randomUUID();
    private readonly lock: SaveLock;
    private readonly requestPath: string;
    private focused = false;
    private timer: ReturnType<typeof setInterval> | undefined;
    private stopped = false;
    private focusRetryAt = 0;
    private focusRetryDelay = 300;
    private focusErrorCode: string | undefined;

    constructor(folder: string, private readonly callbacks: SessionCallbacks) {
        this.lock = new SaveLock(path.join(folder, 'save.session'));
        this.requestPath = path.join(folder, 'save.focus.json');
    }

    public get isOwner(): boolean { return this.lock.isHeld; }

    /** Initial ownership must be established before loading/mutating the game. */
    public initialize(focused: boolean): boolean {
        if (this.stopped) { return false; }
        this.focused = focused;
        if (focused) { this.requestControl(); }
        return this.lock.tryAcquire();
    }

    public start(): void {
        if (this.stopped || this.timer !== undefined) { return; }
        this.timer = setInterval(() => this.poll(), 300);
        this.timer.unref?.();
    }

    public setFocused(focused: boolean): void {
        if (this.stopped) { return; }
        this.focused = focused;
        try {
            if (focused) { this.requestControl(); }
            this.poll();
        } catch (err) { this.callbacks.error(err); }
    }

    /** Only the focus hint is optional; save/lock errors must still surface. */
    private retryFocusAccess(err: unknown): boolean {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (!code || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) { return false; }
        if (this.focusErrorCode !== code) {
            log('Window focus file is unavailable; retrying in the background:', err);
            this.focusErrorCode = code;
        }
        this.focusRetryAt = Date.now() + this.focusRetryDelay;
        this.focusRetryDelay = Math.min(this.focusRetryDelay * 2, 5_000);
        return true;
    }

    private clearFocusRetry(): void {
        if (this.focusErrorCode) { log('Window focus coordination resumed.'); }
        this.focusErrorCode = undefined;
        this.focusRetryAt = 0;
        this.focusRetryDelay = 300;
    }

    private requestControl(): boolean {
        if (Date.now() < this.focusRetryAt) { return false; }
        const tmp = `${this.requestPath}.${this.id}.tmp`;
        try {
            fs.mkdirSync(path.dirname(this.requestPath), { recursive: true });
            fs.writeFileSync(tmp, JSON.stringify({ id: this.id, pid: process.pid }));
            fs.renameSync(tmp, this.requestPath);
            this.clearFocusRetry();
            return true;
        } catch (err) {
            // Never unlink/overwrite the shared destination to force a rename.
            // The current owner keeps the game until a request is published.
            if (this.retryFocusAccess(err)) { return false; }
            throw err;
        } finally {
            try { fs.unlinkSync(tmp); } catch { /* renamed or never created */ }
        }
    }

    public poll(): void {
        if (this.stopped || Date.now() < this.focusRetryAt) { return; }
        try {
            if (this.callbacks.focused) { this.focused = this.callbacks.focused(); }
            let requestedBy: string | undefined;
            try {
                const request = JSON.parse(fs.readFileSync(this.requestPath, 'utf8'));
                if (request && typeof request.id === 'string' && Number.isSafeInteger(request.pid) && request.pid > 0
                    && !processHasExited(request.pid)) { requestedBy = request.id; }
            } catch (err) {
                if (this.retryFocusAccess(err)) { return; }
                if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== 'ENOENT') { throw err; }
            }
            // Recover from missed focus events or an outdated focus request.
            if (this.focused && requestedBy !== this.id) {
                if (!this.requestControl()) { return; }
                requestedBy = this.id;
            }
            this.clearFocusRetry();
            if (this.isOwner) {
                if (!this.focused && requestedBy && requestedBy !== this.id && this.callbacks.releasing()) {
                    this.lock.release();
                }
                return;
            }
            if ((this.focused || !requestedBy || requestedBy === this.id) && this.lock.tryAcquire()) {
                try { this.callbacks.acquired(); }
                catch (err) { this.lock.release(); throw err; }
            } else {
                this.callbacks.following();
            }
        } catch (err) { this.callbacks.error(err); }
    }

    /** Freeze handoffs while the owner finishes its asynchronous shutdown save. */
    public stop(): void {
        this.stopped = true;
        clearInterval(this.timer);
        this.timer = undefined;
    }

    public dispose(): void {
        this.stop();
        this.lock.release();
        // Do not unlink a shared focus request: another window could replace
        // it between checking its contents and deleting it.
    }
}
