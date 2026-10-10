import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Save, type Pet } from '../models';
import { SaveManager } from '../save-manager';

// Keep real filesystem operations, but make named exports spyable for fault injection.
vi.mock('node:fs', async importOriginal => ({ ...await importOriginal<typeof import('node:fs')>() }));

// Real filesystem regressions: these must never touch a user's extension storage.
describe('save persistence and recovery', () => {
    let folder: string;
    let file: string;
    const managers: SaveManager[] = [];
    const pet: Pet = { name: 'Sparky', specie: 'Pikachu', color: 'gen1', candyFed: 12, hp: 70, stamina: 60, friendship: 80, heldItem: 'everstone' };
    const game = (): Save => Object.assign(new Save(), {
        money: 321,
        pets: [{ ...pet }],
        inventory: { candy: 9, oran_berry: 5 },
        decoration: [{ x: 10, y: 12, category: 'FENCES', name: 'OBJECT_01' }],
        plants: [{ x: 20, y: 30, plantId: 'oran_berry_plant', phase: 2, phaseStartTime: '2026-04-20T12:00:00Z', mulch: 'damp_mulch' }],
        autoFeed: true,
    });
    const manager = (): SaveManager => {
        const instance = new SaveManager(folder);
        managers.push(instance);
        return instance;
    };
    const disk = (): Save => JSON.parse(fs.readFileSync(file, 'utf8'));
    const write = (value: unknown, target = file): void => fs.writeFileSync(target, JSON.stringify(value));

    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pokemon-pets-save-test-'));
        file = path.join(folder, 'save.json');
    });

    afterEach(() => {
        for (const instance of managers.splice(0)) { instance.cancelPendingSave(); }
        vi.restoreAllMocks();
        vi.useRealTimers();
        if (path.dirname(folder) !== path.resolve(os.tmpdir()) || !path.basename(folder).startsWith('pokemon-pets-save-test-')) {
            throw new Error('Refusing to clean up a path outside the test temp directory');
        }
        fs.rmSync(folder, { recursive: true, force: true });
    });

    it('preserves the full game across a shutdown flush and restart', () => {
        write(game());
        const first = manager();
        first.loadGame();
        first.save.money = 400;
        first.scheduleSave();
        expect(first.flushSave()).toBe(true);
        const second = manager();
        second.loadGame();
        expect(second.save).toEqual({ ...game(), money: 400 });
        expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'))).toEqual(game());
    });

    it.each(['{broken', '', 'null', '{}', '{"pets":"bad"}'])('never replaces an unrecoverable save (%s)', content => {
        fs.writeFileSync(file, content);
        const instance = manager();
        expect(() => instance.loadGame()).toThrow();
        expect(instance.saveGame()).toBe(false);
        expect(instance.getBackupJson()).toBeUndefined();
        expect(fs.readFileSync(file, 'utf8')).toBe(content);
        expect(fs.readdirSync(folder)).toEqual(['save.json']);
    });

    it('recovers a corrupt save from backup and archives the exact original', () => {
        fs.writeFileSync(file, '{truncated');
        write(game(), `${file}.bak`);
        const instance = manager();
        instance.loadGame();
        expect(instance.save).toEqual(game());
        expect(disk()).toEqual(game());
        expect(instance.recoverySource).toBe(`${file}.bak`);
        const archive = fs.readdirSync(folder).find(name => name.startsWith('save.before-repair.'))!;
        expect(fs.readFileSync(path.join(folder, archive), 'utf8')).toBe('{truncated');
        expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'))).toEqual(game());
    });

    it('uses the session checkpoint when the rolling backup is corrupt', () => {
        fs.writeFileSync(`${file}.bak`, '{truncated');
        write(game(), `${file}.session.bak`);
        const instance = manager();
        instance.loadGame();
        expect(instance.save).toEqual(game());
        expect(instance.recoverySource).toBe(`${file}.session.bak`);
    });

    it('skips an unreadable backup and recovers from the healthy checkpoint', () => {
        fs.writeFileSync(file, '{broken');
        write(game(), `${file}.bak`);
        write(game(), `${file}.session.bak`);
        const read = fs.readFileSync;
        vi.spyOn(fs, 'readFileSync').mockImplementation((...args: any[]) => {
            if (args[0] === `${file}.bak`) { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }
            return (read as any)(...args);
        });
        const instance = manager();
        instance.loadGame();
        expect(instance.recoverySource).toBe(`${file}.session.bak`);
        expect(disk()).toEqual(game());
    });

    it('refuses a fresh game if the only remaining backup cannot be read', () => {
        write(game(), `${file}.bak`);
        const read = fs.readFileSync;
        vi.spyOn(fs, 'readFileSync').mockImplementation((...args: any[]) => {
            if (args[0] === `${file}.bak`) { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }
            return (read as any)(...args);
        });
        expect(() => manager().loadGame()).toThrow('backups exist');
        expect(fs.existsSync(file)).toBe(false);
    });

    it('automatically clears a legacy lock whose owner has exited', () => {
        write(game());
        fs.writeFileSync(`${file}.lock`, '2147483647');
        vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('exited'), { code: 'ESRCH' }); });
        const instance = manager();
        instance.loadGame();
        instance.save.money = 555;
        expect(instance.saveGame()).toBe(true);
        expect(disk().money).toBe(555);
        expect(fs.existsSync(`${file}.lock`)).toBe(false);
    });

    it('retries an initializing write guard without failing save migration', () => {
        vi.useFakeTimers();
        const original = { money: 555, pets: [], decoration: [] };
        write(original);
        fs.mkdirSync(`${file}.guard`);
        const instance = manager();
        expect(() => instance.loadGame()).not.toThrow();
        expect(disk()).toEqual(original);
        expect(instance.getBackupJson()).toBeUndefined();
        vi.advanceTimersByTime(31_000);
        expect(disk().money).toBe(555);
        expect(disk().version).toBe(1);
        expect(instance.getBackupJson()).toBeDefined();
    });

    it('keeps the session checkpoint through multiple successful saves', () => {
        write(game());
        const instance = manager();
        instance.loadGame();
        instance.save.money = 500;
        expect(instance.saveGame()).toBe(true);
        instance.save.money = 600;
        expect(instance.saveGame()).toBe(true);
        expect(JSON.parse(fs.readFileSync(`${file}.session.bak`, 'utf8')).money).toBe(321);
        expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).money).toBe(500);
    });

    it('refuses a new game when only invalid recovery files remain', () => {
        fs.writeFileSync(`${file}.bak`, '{}');
        const instance = manager();
        expect(() => instance.loadGame(JSON.stringify(game()))).toThrow();
        expect(fs.existsSync(file)).toBe(false);
    });

    it('does not confuse read permission errors with a missing file', () => {
        write(game());
        const original = fs.readFileSync;
        const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((...args: any[]) => {
            if (args[0] === file) { throw Object.assign(new Error('Denied'), { code: 'EACCES' }); }
            return (original as any)(...args);
        });
        const instance = manager();
        expect(() => instance.loadGame()).toThrow('Denied');
        expect(instance.saveGame()).toBe(false);
        spy.mockRestore();
        expect(disk()).toEqual(game());
    });

    it('does not downgrade a future-version save even with a usable backup', () => {
        write({ ...game(), version: 999 });
        write(game(), `${file}.bak`);
        expect(() => manager().loadGame()).toThrow('newer version');
        expect(disk().version).toBe(999);
    });

    it('does not downgrade an unknown future schema without a pets field', () => {
        write({ version: 999, team: [pet] });
        write(game(), `${file}.bak`);
        expect(() => manager().loadGame()).toThrow('newer version');
        expect(disk().version).toBe(999);
    });

    it('does not replace a newer recovery copy with an older checkpoint', () => {
        write({ version: 999, team: [pet] }, `${file}.bak`);
        write(game(), `${file}.session.bak`);
        expect(() => manager().loadGame()).toThrow('newer version');
        expect(fs.existsSync(file)).toBe(false);
    });

    it('preserves all Pokémon when reopened with a smaller limit', () => {
        const save = game();
        save.pets = Array.from({ length: 8 }, (_, i) => ({ ...pet, name: `Pet ${i}` }));
        write(save);
        const instance = manager();
        instance.maxPokemon = 2;
        instance.loadGame();
        expect(instance.save.pets).toHaveLength(8);
        expect(instance.addPet(pet)).toBe(false);
        expect(disk().pets).toHaveLength(8);
    });

    it('keeps legacy pets.json after migration, even if the new write fails', () => {
        const legacy = path.join(folder, 'pets.json');
        write([pet], legacy);
        vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk full'); });
        expect(() => manager().loadGame()).toThrow('disk full');
        expect(JSON.parse(fs.readFileSync(legacy, 'utf8'))).toEqual([pet]);
        expect(fs.existsSync(file)).toBe(false);
    });

    it('prefers legacy pets over Settings Sync and never deletes the source', () => {
        write([pet], path.join(folder, 'pets.json'));
        const instance = manager();
        instance.loadGame(JSON.stringify(new Save()));
        expect(instance.save.pets).toEqual([pet]);
        expect(fs.existsSync(path.join(folder, 'pets.json'))).toBe(true);
    });

    it('restores a synced save only when local data is absent', () => {
        const instance = manager();
        instance.loadGame(JSON.stringify(game()));
        expect(disk()).toEqual(game());
        const restarted = manager();
        restarted.loadGame(JSON.stringify(new Save()));
        expect(restarted.save).toEqual(game());
    });

    it('refuses invalid synced data instead of saving and syncing defaults', () => {
        const instance = manager();
        expect(() => instance.loadGame('{}')).toThrow();
        expect(instance.getBackupJson()).toBeUndefined();
        expect(fs.existsSync(file)).toBe(false);
    });

    it('prevents a stale second window from overwriting newer progress', () => {
        write(game());
        const first = manager();
        const second = manager();
        first.loadGame();
        second.loadGame();
        first.save.money = 800;
        expect(first.saveGame()).toBe(true);
        expect(second.getBackupJson()).toBeUndefined();
        second.save.money = 100;
        expect(second.saveGame()).toBe(false);
        expect(second.lastError).toContain('changed outside');
        expect(disk().money).toBe(800);
        second.loadGame();
        second.save.money = 900;
        expect(second.saveGame()).toBe(true);
        expect(disk().money).toBe(900);
    });

    it('does not overwrite externally deleted saves with stale memory', () => {
        write(game());
        const instance = manager();
        instance.loadGame();
        fs.unlinkSync(file);
        expect(instance.saveGame()).toBe(false);
        expect(fs.existsSync(file)).toBe(false);
    });

    it('respects an exclusive writer lock and never removes somebody else’s lock', () => {
        write(game());
        const instance = manager();
        instance.loadGame();
        fs.writeFileSync(`${file}.lock`, 'other writer');
        instance.save.money = 900;
        expect(instance.saveGame()).toBe(false);
        expect(fs.readFileSync(`${file}.lock`, 'utf8')).toBe('other writer');
        expect(disk().money).toBe(321);
        fs.unlinkSync(`${file}.lock`);
        expect(instance.flushSave()).toBe(true);
        expect(disk().money).toBe(900);
    });

    it('retries failed debounced writes during shutdown', () => {
        vi.useFakeTimers();
        write(game());
        const instance = manager();
        instance.loadGame();
        instance.save.money = 900;
        const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('disk full'); });
        instance.scheduleSave();
        vi.runAllTimers();
        expect(instance.getBackupJson()).toBeUndefined();
        spy.mockRestore();
        expect(instance.flushSave()).toBe(true);
        expect(disk().money).toBe(900);
    });

    it('leaves the original and backup intact when the final rename fails', () => {
        write(game());
        const instance = manager();
        instance.loadGame();
        instance.save.money = 900;
        const original = fs.renameSync;
        vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
            if (target === file) { throw new Error('rename denied'); }
            original(source, target);
        });
        expect(instance.saveGame()).toBe(false);
        expect(disk()).toEqual(game());
        expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'))).toEqual(game());
        expect(fs.readdirSync(folder).some(name => name.endsWith('.tmp') || name.endsWith('.lock'))).toBe(false);
    });

    it('rolls back a failed import and leaves the previous save usable', () => {
        write(game());
        const instance = manager();
        instance.loadGame();
        const original = fs.renameSync;
        const spy = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
            if (target === file) { throw new Error('rename denied'); }
            original(source, target);
        });
        expect(instance.replaceSave(new Save())).toBe(false);
        expect(instance.save).toEqual(game());
        expect(disk()).toEqual(game());
        spy.mockRestore();
        instance.scheduleSave();
        expect(instance.flushSave()).toBe(true);
        expect(disk()).toEqual(game());
    });

    it('archives the previous game before a successful import', () => {
        write(game());
        const instance = manager();
        instance.loadGame();
        expect(instance.replaceSave(new Save())).toBe(true);
        const archive = fs.readdirSync(folder).find(name => name.startsWith('save.before-import.'))!;
        expect(JSON.parse(fs.readFileSync(path.join(folder, archive), 'utf8'))).toEqual(game());
        expect(disk().pets).toEqual([]);
    });

    it('retains the displayed game on failed reload, with writes paused', () => {
        write(game());
        const instance = manager();
        instance.loadGame();
        instance.save.money = 777;
        instance.scheduleSave();
        fs.writeFileSync(file, '{bad edit');
        expect(() => instance.loadGame()).toThrow();
        expect(instance.save.money).toBe(777);
        expect(instance.flushSave()).toBe(false);
        expect(fs.readFileSync(file, 'utf8')).toBe('{bad edit');
    });

    it('reloads external edits without flushing pending changes over them', () => {
        write(game());
        const instance = manager();
        instance.loadGame();
        instance.save.money = 500;
        instance.scheduleSave();
        write({ ...game(), money: 800 });
        instance.loadGame();
        expect(instance.save.money).toBe(800);
        expect(disk().money).toBe(800);
    });

    it('backs up malformed fields before repairing them', () => {
        const malformed = { ...game(), pets: [{ ...pet, candyFed: 'bad', hp: 10 }], inventory: { candy: 2.5 }, telemetry: { sessionsCount: 'bad' } };
        write(malformed);
        const instance = manager();
        instance.loadGame();
        expect(instance.save.pets[0].candyFed).toBe(0);
        expect(instance.save.inventory.candy).toBe(2);
        expect(instance.save.telemetry.sessionsCount).toBe(0);
        const archive = fs.readdirSync(folder).find(name => name.startsWith('save.before-repair.'))!;
        expect(JSON.parse(fs.readFileSync(path.join(folder, archive), 'utf8'))).toEqual(malformed);
    });
});
