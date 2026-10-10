import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

// The pretest compile supplies the same Node modules bundled into the extension.
const worker = `
const { SaveManager } = require('./out/save-manager');
const { SaveLock } = require('./out/save-lock');
const { WindowSession } = require('./out/window-session');
const path = require('node:path');
const manager = new SaveManager(process.argv[1]);
const errors = [];
manager.onSaveError = message => errors.push(message);
const session = new WindowSession(process.argv[1], {
  acquired() { manager.readOnly = false; manager.loadGame(); },
  releasing() { if (!manager.flushSave()) return false; manager.readOnly = true; return true; },
  following() { if (manager.hasDiskChanged()) manager.loadGame(); },
  error(error) { errors.push(error.message); },
});
manager.readOnly = !session.initialize(true);
manager.loadGame();
session.start();
process.on('message', request => {
  if (request.action === 'focus') session.setFocused(request.focused);
  if (request.action === 'money' && session.isOwner) { manager.save.money = request.money; manager.scheduleSave(); }
  if (request.action === 'holdGuard') {
    manager.flushSave();
    const guard = new SaveLock(path.join(process.argv[1], 'save.json.guard'));
    if (!guard.tryAcquire()) errors.push('Could not hold write guard');
  }
  process.send({ id: request.id, owner: session.isOwner, money: manager.save.money, errors });
});
process.send({ ready: true });
`;

describe('separate extension-host processes', () => {
    let folder: string;
    const children: ChildProcess[] = [];
    let id = 0;
    beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pokemon-pets-process-test-')); });
    afterEach(async () => {
        for (const child of children.splice(0)) {
            if (child.exitCode === null && child.signalCode === null) {
                const exited = once(child, 'exit');
                child.kill();
                await exited;
            }
        }
        if (path.dirname(folder) !== path.resolve(os.tmpdir()) || !path.basename(folder).startsWith('pokemon-pets-process-test-')) { throw new Error('Unsafe cleanup'); }
        fs.rmSync(folder, { recursive: true, force: true });
    });
    async function openWindow(): Promise<ChildProcess> {
        const child = spawn(process.execPath, ['-e', worker, folder], { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
        children.push(child);
        const [message] = await once(child, 'message');
        expect(message).toEqual({ ready: true });
        return child;
    }
    function request(child: ChildProcess, action = 'status', values: object = {}): Promise<any> {
        const requestId = ++id;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { child.off('message', onMessage); reject(new Error('Worker response timed out')); }, 2500);
            function onMessage(message: any) {
                if (message.id !== requestId) { return; }
                clearTimeout(timer);
                child.off('message', onMessage);
                resolve(message);
            }
            child.on('message', onMessage);
            child.send({ id: requestId, action, ...values });
        });
    }
    async function waitForOwner(child: ChildProcess): Promise<any> {
        for (let attempt = 0; attempt < 20; attempt++) {
            const state = await request(child);
            if (state.owner) { return state; }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error('Window never received ownership');
    }

    it('flushes pending progress and hands ownership to another process', async () => {
        const first = await openWindow();
        await request(first, 'money', { money: 1234 });
        const second = await openWindow();
        expect((await request(second)).owner).toBe(false);
        await request(first, 'focus', { focused: false });
        const state = await waitForOwner(second);
        expect(state.money).toBe(1234);
        expect(state.errors).toEqual([]);
        expect((await request(first)).owner).toBe(false);
    });

    it('recovers both locks after an owning process is forcibly terminated', async () => {
        const first = await openWindow();
        await request(first, 'money', { money: 9876 });
        expect((await request(first, 'holdGuard')).errors).toEqual([]);
        const second = await openWindow();
        const exited = once(first, 'exit');
        first.kill('SIGKILL');
        await exited;
        expect((await waitForOwner(second)).money).toBe(9876);
        await request(second, 'money', { money: 9877 });
        await new Promise(resolve => setTimeout(resolve, 650));
        expect(JSON.parse(fs.readFileSync(path.join(folder, 'save.json'), 'utf8')).money).toBe(9877);
        expect((await request(second)).errors).toEqual([]);
    });
});
