import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SaveManager, DEFAULT_MAX_POKEMONS } from '../save-manager';
import type { Pet, Decoration } from '../models';

vi.mock('node:fs');
vi.mock('../save-lock', () => ({
    SaveLock: class { tryAcquire() { return true; } release() {} },
    checkLegacyLock() {},
}));

const STORAGE = path.join('mock', 'storage');

/** Creates a complete save object with all required fields to avoid migration writes. */
function completeSave(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        money: 0,
        pets: [],
        decoration: [],
        plants: [],
        inventory: {},
        streak: { currentStreak: 0, lastClaimDate: '', longestStreak: 0, totalRewardsClaimed: 0 },
        telemetry: {
            pokemonAdded: {}, pokemonEvolved: {}, candyFed: 0,
            wildPokemonCaught: 0, decorationsPlaced: 0,
            goldEarned: 0, goldSpent: 0, sessionsCount: 0, lastSessionDate: '',
        },
        autoFeed: false,
        ...overrides,
    };
}

describe('SaveManager', () => {
    let manager: SaveManager;

    beforeEach(() => {
        vi.resetAllMocks();
        vi.mocked(fs.readFileSync).mockImplementation(() => { throw Object.assign(new Error('Missing'), { code: 'ENOENT' }); });
        vi.mocked(fs.openSync).mockReturnValue(100);
        manager = new SaveManager(STORAGE);
    });

    // ── constructor ─────────────────────────────────────────────────────

    it('initializes with an empty save', () => {
        expect(manager.save.money).toBe(0);
        expect(manager.save.pets).toEqual([]);
        expect(manager.save.decoration).toEqual([]);
    });

    it('returns the save path containing save.json', () => {
        expect(manager.getSavePath()).toContain('save.json');
    });

    // ── loadGame ────────────────────────────────────────────────────────

    describe('loadGame', () => {
        it('creates storage folder when it does not exist', () => {
            vi.mocked(fs.existsSync).mockReturnValue(false);
            vi.mocked(fs.mkdirSync).mockReturnValue(undefined as any);
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(fs.mkdirSync).toHaveBeenCalledWith(STORAGE, { recursive: true });
        });

        it('loads a valid save file', () => {
            const saveData = {
                money: 250,
                pets: [{ name: 'A', specie: 'B', color: 'C' }],
                decoration: [],
            };
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));

            manager.loadGame();

            expect(manager.save.money).toBe(250);
            expect(manager.save.pets).toHaveLength(1);
            expect(manager.save.decoration).toEqual([]);
        });

        it('does not write file when nothing changed', () => {
            const saveData = completeSave();
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));

            manager.loadGame();

            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });

        it('preserves a corrupt save and refuses to write a new game', () => {
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue('NOT JSON');
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            expect(() => manager.loadGame()).toThrow();
            expect(manager.saveGame()).toBe(false);
            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });

        it('resets money if not a number', () => {
            const saveData = { money: 'invalid', pets: [], decoration: [] };
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.money).toBe(0);
            expect(fs.writeFileSync).toHaveBeenCalled();
        });

        it('preserves existing pets above the configured maximum', () => {
            const pets = Array.from({ length: 10 }, (_, i) => ({
                name: `Pet${i}`,
                specie: 'S',
                color: 'C',
            }));
            const saveData = { money: 0, pets, decoration: [] };
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.pets).toHaveLength(10);
            expect(fs.writeFileSync).toHaveBeenCalled();
        });

        it('rejects an invalid Pokémon list without replacing the save', () => {
            const saveData = { money: 0, pets: 'bad', decoration: [] };
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            expect(() => manager.loadGame()).toThrow();
            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });

        it('resets decoration if not an array', () => {
            const saveData = { money: 0, pets: [], decoration: null };
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.decoration).toEqual([]);
        });

        it('keeps valid pets at exactly the maximum count', () => {
            const pets = Array.from({ length: DEFAULT_MAX_POKEMONS }, (_, i) => ({
                name: `Pet${i}`,
                specie: 'S',
                color: 'C',
                candyFed: 0,
                hp: 50,
                stamina: 50,
                friendship: 75,
            }));
            const saveData = completeSave({ pets });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));

            manager.loadGame();

            expect(manager.save.pets).toHaveLength(DEFAULT_MAX_POKEMONS);
            // No trimming needed → no write
            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });
    });

    // ── saveGame ────────────────────────────────────────────────────────

    describe('saveGame', () => {
        it('writes prettified JSON to disk immediately', () => {
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});
            manager.save.money = 100;

            manager.saveGame();

            expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
            const writtenPath = vi.mocked(fs.writeFileSync).mock.calls[0][0];
            const writtenData = vi.mocked(fs.writeFileSync).mock.calls[0][1] as string;

            expect(String(writtenPath)).toContain('save.json');
            expect(JSON.parse(writtenData).money).toBe(100);
        });
    });

    // ── scheduleSave / flushSave ────────────────────────────────────────

    describe('scheduleSave', () => {
        beforeEach(() => {
            vi.useFakeTimers();
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('writes to disk after the debounce delay', () => {
            manager.save.money = 42;
            manager.scheduleSave();

            expect(fs.writeFileSync).not.toHaveBeenCalled();
            vi.runAllTimers();
            expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
        });

        it('coalesces multiple rapid calls into a single write', () => {
            manager.scheduleSave();
            manager.scheduleSave();
            manager.scheduleSave();

            vi.runAllTimers();
            expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
        });

        it('flushSave writes immediately if a save is pending', () => {
            manager.scheduleSave();
            expect(fs.writeFileSync).not.toHaveBeenCalled();

            manager.flushSave();
            expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
        });

        it('flushSave does nothing when no save is pending', () => {
            manager.flushSave();
            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });

        it('saveGame clears a pending scheduled save', () => {
            manager.scheduleSave();
            manager.saveGame();
            expect(fs.writeFileSync).toHaveBeenCalledTimes(1);

            vi.runAllTimers();
            // Still only 1 call - the scheduled save was cleared
            expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
        });
    });

    // ── addPet ──────────────────────────────────────────────────────────

    describe('addPet', () => {
        beforeEach(() => {
            vi.useFakeTimers();
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('adds a pet and schedules a save', () => {
            const pet: Pet = { name: 'Spark', specie: 'Pikachu', color: 'gen1' };
            expect(manager.addPet(pet)).toBe(true);
            expect(manager.save.pets).toHaveLength(1);
            expect(manager.save.pets[0].name).toBe('Spark');
            vi.runAllTimers();
            expect(fs.writeFileSync).toHaveBeenCalled();
        });

        it('rejects when at max capacity', () => {
            manager.save.pets = Array.from({ length: DEFAULT_MAX_POKEMONS }, (_, i) => ({
                name: `P${i}`,
                specie: 'S',
                color: 'C',
            }));

            const pet: Pet = { name: 'Extra', specie: 'S', color: 'C' };
            expect(manager.addPet(pet)).toBe(false);
            expect(manager.save.pets).toHaveLength(DEFAULT_MAX_POKEMONS);
            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });
    });

    // ── removePet ───────────────────────────────────────────────────────

    describe('removePet', () => {
        beforeEach(() => {
            vi.useFakeTimers();
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});
            manager.save.pets = [
                { name: 'A', specie: 'SA', color: 'C' },
                { name: 'B', specie: 'SB', color: 'C' },
            ];
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('removes and returns the pet at the given index', () => {
            const removed = manager.removePet(0);
            expect(removed?.name).toBe('A');
            expect(manager.save.pets).toHaveLength(1);
            expect(manager.save.pets[0].name).toBe('B');
            vi.runAllTimers();
            expect(fs.writeFileSync).toHaveBeenCalled();
        });

        it('returns undefined for a positive out-of-range index', () => {
            expect(manager.removePet(5)).toBeUndefined();
            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });

        it('returns undefined for a negative index', () => {
            expect(manager.removePet(-1)).toBeUndefined();
            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });
    });

    // ── updateMoney ─────────────────────────────────────────────────────

    describe('updateMoney', () => {
        it('sets money and schedules a save', () => {
            vi.useFakeTimers();
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});
            manager.updateMoney(999);
            expect(manager.save.money).toBe(999);
            vi.runAllTimers();
            expect(fs.writeFileSync).toHaveBeenCalled();
            vi.useRealTimers();
        });
    });

    // ── Decoration management ───────────────────────────────────────────

    describe('decoration management', () => {
        const decor: Decoration = { x: 10, y: 20, category: 'plant', name: 'tree' };

        beforeEach(() => {
            vi.useFakeTimers();
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('addDecor pushes and schedules a save', () => {
            manager.addDecor(decor);
            expect(manager.save.decoration).toHaveLength(1);
            expect(manager.save.decoration[0]).toEqual(decor);
            vi.runAllTimers();
            expect(fs.writeFileSync).toHaveBeenCalled();
        });

        it('moveDecor updates position and schedules a save', () => {
            manager.save.decoration.push({ ...decor });
            manager.moveDecor(0, 50, 60);
            expect(manager.save.decoration[0].x).toBe(50);
            expect(manager.save.decoration[0].y).toBe(60);
            vi.runAllTimers();
            expect(fs.writeFileSync).toHaveBeenCalled();
        });

        it('moveDecor does nothing for an invalid index', () => {
            manager.moveDecor(99, 1, 2);
            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });

        it('removeDecor removes and schedules a save', () => {
            manager.save.decoration.push({ ...decor });
            manager.removeDecor(0);
            expect(manager.save.decoration).toHaveLength(0);
            vi.runAllTimers();
            expect(fs.writeFileSync).toHaveBeenCalled();
        });
    });

    // ── DEFAULT_MAX_POKEMONS constant ──────────────────────────────────

    it('exports DEFAULT_MAX_POKEMONS as 6', () => {
        expect(DEFAULT_MAX_POKEMONS).toBe(6);
    });

    // ── updateInventory ─────────────────────────────────────────────────

    describe('updateInventory', () => {
        beforeEach(() => {
            vi.useFakeTimers();
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('sets a consumable count and schedules a save', () => {
            manager.updateInventory('candy', 5);
            expect(manager.save.inventory.candy).toBe(5);
            vi.runAllTimers();
            expect(fs.writeFileSync).toHaveBeenCalled();
        });

        it('clamps negative amount to zero and removes key', () => {
            manager.updateInventory('candy', -3);
            expect(manager.save.inventory.candy).toBeUndefined();
        });

        it('removes key when set to zero', () => {
            manager.save.inventory.candy = 5;
            manager.updateInventory('candy', 0);
            expect(manager.save.inventory.candy).toBeUndefined();
        });

        it('supports multiple different consumables', () => {
            manager.updateInventory('candy', 3);
            manager.updateInventory('fire_stone', 1);
            expect(manager.save.inventory.candy).toBe(3);
            expect(manager.save.inventory.fire_stone).toBe(1);
        });
    });

    // ── getConsumableCount ───────────────────────────────────────────────

    describe('getConsumableCount', () => {
        it('returns 0 for missing consumable', () => {
            expect(manager.getConsumableCount('candy')).toBe(0);
        });

        it('returns the stored count', () => {
            manager.save.inventory.fire_stone = 3;
            expect(manager.getConsumableCount('fire_stone')).toBe(3);
        });
    });

    // ── inventory validation in loadGame ─────────────────────────────────

    describe('inventory validation', () => {
        it('initializes inventory when missing from save', () => {
            const saveData = { money: 0, pets: [], decoration: [] };
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.inventory).toEqual({});
        });

        it('resets inventory when not an object', () => {
            const saveData = completeSave({ inventory: 'bad' });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.inventory).toEqual({});
        });

        it('resets inventory when an array', () => {
            const saveData = completeSave({ inventory: [1, 2] });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.inventory).toEqual({});
        });

        it('resets invalid consumable values to zero', () => {
            const saveData = completeSave({ inventory: { candy: 'bad', fire_stone: -5 } });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.inventory.candy).toBe(0);
            expect(manager.save.inventory.fire_stone).toBe(0);
        });

        it('preserves valid inventory', () => {
            const saveData = completeSave({ inventory: { candy: 10, fire_stone: 2 } });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));

            manager.loadGame();

            expect(manager.save.inventory.candy).toBe(10);
            expect(manager.save.inventory.fire_stone).toBe(2);
            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });
    });

    // ── updatePetStats ──────────────────────────────────────────────────

    describe('updatePetStats', () => {
        beforeEach(() => {
            vi.useFakeTimers();
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});
            manager.save.pets = [
                { name: 'A', specie: 'SA', color: 'C', hp: 50, stamina: 50 },
            ];
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('updates hp and stamina and schedules a save', () => {
            manager.updatePetStats(0, 30, 20);
            expect(manager.save.pets[0].hp).toBe(30);
            expect(manager.save.pets[0].stamina).toBe(20);
            vi.runAllTimers();
            expect(fs.writeFileSync).toHaveBeenCalled();
        });

        it('clamps negative values to zero', () => {
            manager.updatePetStats(0, -10, -5);
            expect(manager.save.pets[0].hp).toBe(0);
            expect(manager.save.pets[0].stamina).toBe(0);
        });

        it('does nothing for invalid index', () => {
            manager.updatePetStats(99, 10, 10);
            expect(manager.save.pets[0].hp).toBe(50);
            expect(manager.save.pets[0].stamina).toBe(50);
        });
    });

    // ── HP/Stamina validation in loadGame ───────────────────────────────

    describe('HP/Stamina validation', () => {
        it('initializes missing hp and stamina to max values', () => {
            const saveData = completeSave({
                pets: [{ name: 'A', specie: 'SA', color: 'C', candyFed: 0 }],
            });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.pets[0].hp).toBe(50); // 50 + 0*2
            expect(manager.save.pets[0].stamina).toBe(50);
        });

        it('clamps hp and stamina to max when they exceed it', () => {
            const saveData = completeSave({
                pets: [{ name: 'A', specie: 'SA', color: 'C', candyFed: 0, hp: 999, stamina: 999 }],
            });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.pets[0].hp).toBe(50);
            expect(manager.save.pets[0].stamina).toBe(50);
        });

        it('preserves valid hp and stamina values', () => {
            const saveData = completeSave({
                pets: [{ name: 'A', specie: 'SA', color: 'C', candyFed: 10, hp: 60, stamina: 40 }],
            });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));

            manager.loadGame();

            expect(manager.save.pets[0].hp).toBe(60);
            expect(manager.save.pets[0].stamina).toBe(40);
        });

    // ── Hardening: corrupt-but-parseable saves ──────────────────────────

    describe('corrupt-but-parseable saves', () => {
        it.each([['null', 'null'], ['number', '5'], ['string', '"x"'], ['boolean', 'true'], ['array', '[1,2]']])(
            'refuses to overwrite valid JSON that is not a save (%s)',
            (_label, content) => {
                vi.mocked(fs.existsSync).mockReturnValue(true);
                vi.mocked(fs.readFileSync).mockReturnValue(content);
                vi.mocked(fs.writeFileSync).mockImplementation(() => {});

                expect(() => manager.loadGame()).toThrow();
                expect(fs.writeFileSync).not.toHaveBeenCalled();
            },
        );
    });

    // ── Hardening: streak sanitization ──────────────────────────────────

    describe('streak validation', () => {
        it('merges an incomplete streak object with defaults (no NaN poisoning)', () => {
            const saveData = completeSave({ streak: {} });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.streak.currentStreak).toBe(0);
            expect(manager.save.streak.longestStreak).toBe(0);
            expect(manager.save.streak.lastClaimDate).toBe('');
            expect(manager.save.streak.totalRewardsClaimed).toBe(0);
        });

        it('replaces non-numeric streak fields with defaults', () => {
            const saveData = completeSave({ streak: { currentStreak: 'NaN!', lastClaimDate: 5, longestStreak: -3, totalRewardsClaimed: null } });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.streak).toEqual({ currentStreak: 0, lastClaimDate: '', longestStreak: 0, totalRewardsClaimed: 0 });
        });
    });

    // ── Hardening: plant & decoration validation ────────────────────────

    describe('plant and decoration validation', () => {
        it('drops malformed plant entries so indices stay aligned', () => {
            const good = { x: 10, y: 20, plantId: 'oran_berry_plant', phase: 2, phaseStartTime: new Date().toISOString() };
            const unknownId = { x: 0, y: 0, plantId: 'retired_plant', phase: 0, phaseStartTime: new Date().toISOString() };
            const saveData = completeSave({ plants: [null, { x: 'bad' }, good, unknownId, 42] });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.plants).toHaveLength(1);
            expect(manager.save.plants[0].plantId).toBe('oran_berry_plant');
        });

        it('repairs invalid plant phase and timestamps', () => {
            const saveData = completeSave({ plants: [{ x: 0, y: 0, plantId: 'razz_berry_plant', phase: -2, phaseStartTime: 'garbage', mulch: 'unknown_mulch' }] });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.plants[0].phase).toBe(0);
            expect(Number.isNaN(new Date(manager.save.plants[0].phaseStartTime).getTime())).toBe(false);
            expect(manager.save.plants[0].mulch).toBeUndefined();
        });

        it('drops malformed decoration entries', () => {
            const good = { x: 1, y: 2, category: 'FENCES', name: 'OBJECT_01' };
            const saveData = completeSave({ decoration: [good, { category: 'X' }, 'junk'] });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.decoration).toEqual([good]);
        });

        it('migrates typo\'d DECOR_PLANTS preset names', () => {
            const saveData = completeSave({ decoration: [{ x: 0, y: 0, category: 'DECOR_PLANTS', name: 'OBJECCT_12' }] });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.decoration[0].name).toBe('OBJECT_12');
        });
    });

    // ── Hardening: achievement progress validation ──────────────────────

    describe('progress validation', () => {
        it('prunes unknown achievement ids and form names (anti-inflation)', () => {
            const saveData = completeSave({
                progress: {
                    counters: { candyFed: 5, bogus: -3 },
                    formsOwned: { pikachu: 1, not_a_pokemon: 1 },
                    unlocked: { boulder: '2026-01-01', fake_badge: '2026-01-01', cascade: 42 },
                },
            });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.progress.counters.candyFed).toBe(5);
            expect(manager.save.progress.counters.bogus).toBe(0);
            expect(manager.save.progress.formsOwned).toEqual({ pikachu: 1 });
            expect(manager.save.progress.unlocked).toEqual({ boulder: '2026-01-01' });
        });

        it('initializes missing progress silently, seeded from telemetry', () => {
            const saveData = completeSave({
                telemetry: {
                    pokemonAdded: {}, pokemonEvolved: {}, candyFed: 42,
                    wildPokemonCaught: 7, decorationsPlaced: 3,
                    goldEarned: 1000, goldSpent: 500, sessionsCount: 1, lastSessionDate: '',
                },
            });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));

            manager.loadGame();

            expect(manager.save.progress.counters.candyFed).toBe(42);
            expect(manager.save.progress.counters.wildCaught).toBe(7);
            expect(manager.save.progress.counters.goldEarnedTotal).toBe(1000);
            // Pure absence of progress/calendar must not force a rewrite
            expect(fs.writeFileSync).not.toHaveBeenCalled();
        });
    });

    // ── Atomic writes ───────────────────────────────────────────────────

    describe('atomic writes', () => {
        it('writes to a temp file and renames it over the save', () => {
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});
            vi.mocked(fs.renameSync).mockImplementation(() => {});

            expect(manager.saveGame()).toBe(true);

            const writtenPath = String(vi.mocked(fs.writeFileSync).mock.calls[0][0]);
            expect(writtenPath.endsWith('.tmp')).toBe(true);
            expect(fs.renameSync).toHaveBeenCalledWith(writtenPath, manager.getSavePath());
        });

        it('returns false instead of throwing when the disk write fails', () => {
            vi.mocked(fs.writeFileSync).mockImplementation(() => { throw new Error('ENOSPC'); });

            expect(() => manager.saveGame()).not.toThrow();
            expect(manager.saveGame()).toBe(false);
        });
    });

    // ── HP/Stamina validation in loadGame (continued) ───────────────────

    describe('HP/Stamina validation (edge)', () => {
        it('resets hp and stamina of 0 to max (pets with 0 HP should have been removed)', () => {
            const saveData = completeSave({
                pets: [{ name: 'A', specie: 'SA', color: 'C', candyFed: 5, hp: 0, stamina: 0 }],
            });
            vi.mocked(fs.existsSync).mockReturnValue(true);
            vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saveData));
            vi.mocked(fs.writeFileSync).mockImplementation(() => {});

            manager.loadGame();

            expect(manager.save.pets[0].hp).toBe(60);  // 50 + 5*2
            expect(manager.save.pets[0].stamina).toBe(60);
        });
    });
    });
});
