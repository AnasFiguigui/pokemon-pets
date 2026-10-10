import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SaveLock, checkLegacyLock } from '../save-lock';
import { WindowSession } from '../window-session';
import { SaveManager } from '../save-manager';
import { Save } from '../models';

vi.mock('node:fs', async importOriginal => ({ ...await importOriginal<typeof import('node:fs')>() }));

describe('cross-window save ownership', () => {
    let folder: string;
    const sessions: WindowSession[] = [];
    const managers: SaveManager[] = [];
    const locks: SaveLock[] = [];
    const deadPid = 2147483647;

    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pokemon-pets-window-test-'));
        // No dependence on which process IDs happen to exist on the test host.
        const kill = process.kill;
        vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
            if (pid === deadPid) { throw Object.assign(new Error('Exited'), { code: 'ESRCH' }); }
            return kill(pid, signal);
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        for (const session of sessions.splice(0)) { session.dispose(); }
        for (const manager of managers.splice(0)) { manager.cancelPendingSave(); }
        for (const lock of locks.splice(0)) { lock.release(); }
        vi.useRealTimers();
        if (path.dirname(folder) !== path.resolve(os.tmpdir()) || !path.basename(folder).startsWith('pokemon-pets-window-test-')) { throw new Error('Unsafe cleanup'); }
        fs.rmSync(folder, { recursive: true, force: true });
    });

    function makeWindow(focused: boolean) {
        const manager = new SaveManager(folder);
        managers.push(manager);
        const errors = vi.fn();
        manager.onSaveError = errors;
        const session = new WindowSession(folder, {
            acquired() { manager.readOnly = false; manager.loadGame(); },
            releasing() {
                if (!manager.flushSave()) { return false; }
                manager.readOnly = true;
                return true;
            },
            following() { if (manager.hasDiskChanged()) { manager.loadGame(); } },
            error: errors,
        });
        sessions.push(session);
        manager.readOnly = !session.initialize(focused);
        manager.loadGame();
        return { manager, session, errors };
    }

    function lockFor(directory: string) {
        const lock = new SaveLock(directory);
        locks.push(lock);
        return lock;
    }

    it('opens a second window without overwriting the game or showing a save error', () => {
        const first = makeWindow(true);
        first.manager.save.money = 400;
        first.manager.scheduleSave();
        const second = makeWindow(true);
        expect(second.manager.readOnly).toBe(true);
        expect(second.manager.saveGame()).toBe(false);
        first.session.setFocused(false);
        second.session.poll();
        expect(second.session.isOwner).toBe(true);
        expect(first.session.isOwner).toBe(false);
        expect(second.manager.save.money).toBe(400);
        expect(first.errors).not.toHaveBeenCalled();
        expect(second.errors).not.toHaveBeenCalled();
    });

    it('hands control back and forth without losing pending changes', () => {
        const first = makeWindow(true);
        first.manager.save.money = 500;
        first.manager.scheduleSave();
        const second = makeWindow(true);
        first.session.setFocused(false);
        second.session.poll();
        second.manager.save.inventory.candy = 8;
        second.manager.scheduleSave();
        first.session.setFocused(true);
        second.session.setFocused(false);
        first.session.poll();
        expect(first.manager.save.money).toBe(500);
        expect(first.manager.save.inventory.candy).toBe(8);
        expect(first.session.isOwner).toBe(true);
        expect(second.manager.readOnly).toBe(true);
        expect(first.errors).not.toHaveBeenCalled();
        expect(second.errors).not.toHaveBeenCalled();
    });

    it.each(['EPERM', 'EACCES', 'EBUSY'])('quietly retries a blocked focus rename (%s) without losing ownership or progress', code => {
        vi.useFakeTimers();
        const first = makeWindow(true);
        first.manager.save.money = 444;
        first.manager.scheduleSave();
        first.session.start();
        const focusPath = path.join(folder, 'save.focus.json');
        const originalFocus = fs.readFileSync(focusPath, 'utf8');
        const rename = fs.renameSync;
        let attempts = 0;
        const blocked = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
            if (target === focusPath) {
                attempts++;
                throw Object.assign(new Error('focus file busy'), { code });
            }
            rename(source, target);
        });
        const second = makeWindow(true);
        second.session.start();
        first.session.setFocused(false);
        vi.advanceTimersByTime(30_000);
        expect(attempts).toBeGreaterThan(1);
        expect(attempts).toBeLessThanOrEqual(12);
        expect(fs.readFileSync(focusPath, 'utf8')).toBe(originalFocus);
        expect(fs.readdirSync(folder).filter(name => name.startsWith('save.focus.') && name.endsWith('.tmp'))).toEqual([]);
        expect(first.session.isOwner).toBe(true);
        expect(second.session.isOwner).toBe(false);
        expect(first.errors).not.toHaveBeenCalled();
        expect(second.errors).not.toHaveBeenCalled();
        blocked.mockRestore();
        vi.advanceTimersByTime(6_000);
        expect(first.session.isOwner).toBe(false);
        expect(second.session.isOwner).toBe(true);
        expect(second.manager.save.money).toBe(444);
        expect(second.errors).not.toHaveBeenCalled();
    });

    it('quietly retries a blocked focus read without handing control to a second writer', () => {
        vi.useFakeTimers();
        const first = makeWindow(true);
        const second = makeWindow(true);
        first.session.start();
        second.session.start();
        const read = fs.readFileSync;
        const blocked = vi.spyOn(fs, 'readFileSync').mockImplementation((...args: any[]) => {
            if (args[0] === path.join(folder, 'save.focus.json')) {
                throw Object.assign(new Error('focus file busy'), { code: 'EPERM' });
            }
            return (read as any)(...args);
        });
        first.session.setFocused(false);
        vi.advanceTimersByTime(3_000);
        expect(first.session.isOwner).toBe(true);
        expect(second.session.isOwner).toBe(false);
        expect(first.errors).not.toHaveBeenCalled();
        expect(second.errors).not.toHaveBeenCalled();
        blocked.mockRestore();
        vi.advanceTimersByTime(6_000);
        expect(first.session.isOwner).toBe(false);
        expect(second.session.isOwner).toBe(true);
    });

    it('follows disk changes without saving from the inactive window', () => {
        const first = makeWindow(true);
        const second = makeWindow(false);
        first.manager.save.money = 700;
        expect(first.manager.saveGame()).toBe(true);
        const write = vi.spyOn(fs, 'writeFileSync');
        second.session.poll();
        expect(second.manager.save.money).toBe(700);
        expect(write).not.toHaveBeenCalled();
        expect(second.manager.getBackupJson()).toBeUndefined();
    });

    it('retains the writer when the handoff flush fails, then retries', () => {
        const first = makeWindow(true);
        first.manager.save.money = 900;
        first.manager.scheduleSave();
        const second = makeWindow(true);
        const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk full'); });
        first.session.setFocused(false);
        second.session.poll();
        expect(first.session.isOwner).toBe(true);
        expect(second.session.isOwner).toBe(false);
        rename.mockRestore();
        first.session.poll();
        second.session.poll();
        expect(second.session.isOwner).toBe(true);
        expect(second.manager.save.money).toBe(900);
    });

    it('continues background activity in the last owner when all windows lose focus', () => {
        const first = makeWindow(true);
        first.session.setFocused(false);
        expect(first.session.isOwner).toBe(true);
        expect(first.manager.readOnly).toBe(false);
    });

    it('takes over after the owning window closes', () => {
        const first = makeWindow(true);
        const second = makeWindow(true);
        first.manager.save.money = 600;
        first.manager.saveGame();
        first.session.dispose();
        second.session.poll();
        expect(second.session.isOwner).toBe(true);
        expect(second.manager.save.money).toBe(600);
    });

    it('automatically recovers a dead process’s session and write guards', () => {
        fs.writeFileSync(path.join(folder, 'save.json'), JSON.stringify(new Save()));
        for (const name of ['save.session', 'save.json.guard']) {
            const directory = path.join(folder, name);
            fs.mkdirSync(directory);
            fs.writeFileSync(path.join(directory, `owner-${deadPid}-abc`), '');
        }
        const window = makeWindow(true);
        expect(window.session.isOwner).toBe(true);
        window.manager.save.money = 800;
        expect(window.manager.saveGame()).toBe(true);
        expect(window.errors).not.toHaveBeenCalled();
    });

    it('reclaims an abandoned legacy file lock, but not a living owner’s', () => {
        const file = path.join(folder, 'save.json.lock');
        fs.writeFileSync(file, String(deadPid));
        checkLegacyLock(file);
        expect(fs.existsSync(file)).toBe(false);
        fs.writeFileSync(file, String(process.pid));
        expect(() => checkLegacyLock(file)).toThrow();
        expect(fs.readFileSync(file, 'utf8')).toBe(String(process.pid));
    });

    it('does not treat EPERM as proof that a process exited', () => {
        const directory = path.join(folder, 'guard');
        fs.mkdirSync(directory);
        fs.writeFileSync(path.join(directory, `owner-${deadPid}-abc`), '');
        vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
        expect(lockFor(directory).tryAcquire()).toBe(false);
        expect(fs.readdirSync(directory)).toHaveLength(1);
    });

    it('waits for a fresh empty lock and recovers an abandoned empty lock after grace', () => {
        const directory = path.join(folder, 'guard');
        fs.mkdirSync(directory);
        const lock = lockFor(directory);
        expect(lock.tryAcquire()).toBe(false);
        const past = new Date(Date.now() - 60_000);
        fs.utimesSync(directory, past, past);
        expect(lock.tryAcquire()).toBe(true);
    });

    it('cleans up its own marker if checking a newly acquired lock fails', () => {
        const directory = path.join(folder, 'guard');
        const lock = lockFor(directory);
        const read = vi.spyOn(fs, 'readdirSync').mockImplementationOnce(() => {
            throw Object.assign(new Error('temporarily denied'), { code: 'EACCES' });
        });
        expect(() => lock.tryAcquire()).toThrow('temporarily denied');
        expect(lock.isHeld).toBe(false);
        read.mockRestore();
        expect(lockFor(directory).tryAcquire()).toBe(true);
    });

    it('never removes a replacement owner during concurrent stale-lock cleanup', () => {
        const directory = path.join(folder, 'guard');
        fs.mkdirSync(directory);
        const deadMarker = path.join(directory, `owner-${deadPid}-abc`);
        fs.writeFileSync(deadMarker, '');
        const unlink = fs.unlinkSync;
        const replacement = lockFor(directory);
        vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (target === deadMarker) {
                unlink(target);
                fs.rmdirSync(directory);
                expect(replacement.tryAcquire()).toBe(true);
                return;
            }
            unlink(target);
        });
        expect(lockFor(directory).tryAcquire()).toBe(false);
        expect(replacement.isHeld).toBe(true);
        expect(fs.readdirSync(directory)).toHaveLength(1);
    });

    it('polls for automatic handoff and releases ownership on disposal', () => {
        vi.useFakeTimers();
        const first = makeWindow(true);
        first.session.start();
        const second = makeWindow(true);
        second.session.start();
        first.session.setFocused(false);
        vi.advanceTimersByTime(300);
        expect(second.session.isOwner).toBe(true);
        second.session.dispose();
        expect(second.session.isOwner).toBe(false);
    });

    it('does not create duplicate pollers or restart a stopped session', () => {
        vi.useFakeTimers();
        const first = makeWindow(true);
        first.session.start();
        const timerCount = vi.getTimerCount();
        first.session.start();
        expect(vi.getTimerCount()).toBe(timerCount);
        first.session.stop();
        expect(first.session.isOwner).toBe(true);
        first.session.start();
        expect(vi.getTimerCount()).toBe(timerCount - 1);
        first.session.dispose();
        first.session.setFocused(true);
        first.session.poll();
        expect(first.session.initialize(true)).toBe(false);
        expect(first.session.isOwner).toBe(false);
    });

    it('does not let a paused creator join a replacement owner’s directory', () => {
        const directory = path.join(folder, 'guard');
        const first = lockFor(directory);
        const replacement = lockFor(directory);
        const open = fs.openSync;
        let paused = false;
        vi.spyOn(fs, 'openSync').mockImplementation((...args: any[]) => {
            if (!paused) {
                paused = true;
                // Model a long pause after mkdir: the empty directory was
                // reclaimed and a new owner acquired it before open resumes.
                fs.rmdirSync(directory);
                expect(replacement.tryAcquire()).toBe(true);
            }
            return (open as any)(...args);
        });
        expect(first.tryAcquire()).toBe(false);
        expect(replacement.isHeld).toBe(true);
        expect(fs.readdirSync(directory)).toHaveLength(1);
    });

    it('repairs a malformed focus request without stopping ownership', () => {
        const window = makeWindow(true);
        fs.writeFileSync(path.join(folder, 'save.focus.json'), 'null');
        window.session.poll();
        expect(window.session.isOwner).toBe(true);
        expect(window.errors).not.toHaveBeenCalled();
        expect(JSON.parse(fs.readFileSync(path.join(folder, 'save.focus.json'), 'utf8')).pid).toBe(process.pid);
    });
});
