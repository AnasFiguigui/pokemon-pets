import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Decoration, Pet, PlantInstance, Save, SAVE_VERSION, MAX_CANDY_FED, VALID_MULCH_IDS, defaultCalendar, defaultProgress, getMaxHp, getMaxStamina } from './models';
import { PlantTypes, Pokemons } from './game-data';
import { Achievements } from './achievements';
import { log } from './log';
import { SaveLock, checkLegacyLock } from './save-lock';

/** Known plant-type ids - plants with retired/unknown ids are dropped on load
 *  so extension and webview plant indices always line up 1:1. */
const KNOWN_PLANT_IDS: ReadonlySet<string> = new Set(PlantTypes.map(p => p.id));

/** Known achievement ids - unknown keys in `unlocked` would inflate the
 *  completionist badge count. */
const KNOWN_ACHIEVEMENT_IDS: ReadonlySet<string> = new Set(Achievements.map(a => a.id));

/** All known form names (lowercased) - unknown keys in `formsOwned` would
 *  inflate the collection badge counts. */
const KNOWN_FORM_NAMES: ReadonlySet<string> = new Set(
    Object.values(Pokemons).flat().flatMap(species => species.forms.map(f => f.name.toLowerCase())),
);

export const DEFAULT_MAX_POKEMONS = 6;
export const HARD_CAP_POKEMONS = 12;

/** Upper bound for the money balance (prevents overflow). */
export const MAX_MONEY = 999_999_999;

/** ENOENT alone means a new game; access and other I/O errors must propagate. */
function readOptional(file: string): string | null {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return null; }
        throw err;
    }
}

class SaveVersionError extends Error {}

function parseSave(json: string): Save {
    const parsed: unknown = JSON.parse(json);
    if (!isPlainObject(parsed)) { throw new Error('Save must contain an object'); }
    if (typeof parsed.version === 'number' && parsed.version > SAVE_VERSION) {
        throw new SaveVersionError('This save needs a newer version of Pokemon Pets');
    }
    if (!Array.isArray(parsed.pets)) { throw new Error('Save must contain a Pokémon list'); }
    return parsed as unknown as Save;
}

/** Default inventory data for new or missing saves. */
function defaultInventory() {
    return {} as Record<string, number>;
}

/** Default streak data for new or missing saves. */
function defaultStreak() {
    return { currentStreak: 0, lastClaimDate: '', longestStreak: 0, totalRewardsClaimed: 0 };
}

/** Default telemetry data for new or missing saves. */
function defaultTelemetry() {
    return {
        pokemonAdded: {}, pokemonEvolved: {}, candyFed: 0,
        wildPokemonCaught: 0, decorationsPlaced: 0,
        goldEarned: 0, goldSpent: 0, sessionsCount: 0, lastSessionDate: '',
    };
}

/** True when the value is a plain (non-array, non-null) object. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Coerces a value to a non-negative integer, falling back to the given default. */
function toNonNegativeInt(value: unknown, fallback = 0): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/**
 * Old preset keys with typos that were persisted into saves.
 * Kept as a migration map so renamed presets still resolve.
 */
const DECOR_PLANTS_NAME_FIXES: Readonly<Record<string, string>> = {
    OBJECT__11: 'OBJECT_11',
    OBJECCT_12: 'OBJECT_12', OBJECCT_13: 'OBJECT_13', OBJECCT_14: 'OBJECT_14',
    OBJECCT_15: 'OBJECT_15', OBJECCT_16: 'OBJECT_16', OBJECCT_17: 'OBJECT_17',
    OBJECCT_18: 'OBJECT_18', OBJECCT_19: 'OBJECT_19', OBJECCT_20: 'OBJECT_20',
    OBJECCT_21: 'OBJECT_21', OBJECCT_22: 'OBJECT_22', OBJECCT_23: 'OBJECT_23',
    OBJECCT_24: 'OBJECT_24', OBJECCT_25: 'OBJECT_25',
};

export class SaveManager {
    private readonly storageFolder: string;
    private readonly savePath: string;
    public save: Save;
    public maxPokemon: number = DEFAULT_MAX_POKEMONS;

    /** Debounce timer for batching rapid saves into a single disk write. */
    private saveTimer: ReturnType<typeof setTimeout> | undefined;
    private static readonly SAVE_DELAY_MS = 500;
    private diskSnapshot: string | null | undefined;
    private dirty = false;
    private writeBlocked = false;
    private sessionBackupMade = false;
    public readOnly = false;
    public lastError: string | undefined;
    public recoverySource: string | undefined;
    public onSaveError: ((message: string) => void) | undefined;

    constructor(storageFolder: string) {
        this.storageFolder = storageFolder;
        this.savePath = path.join(storageFolder, 'save.json');
        this.save = new Save();
    }

    /** Returns the full path to the save.json file. */
    public getSavePath(): string {
        return this.savePath;
    }

    /** Loads a local save, then recovery copies, then legacy/synced data. */
    public loadGame(syncedBackup?: string): void {
        this.cancelPendingSave();
        const previousSave = this.save;
        this.writeBlocked = true;
        this.recoverySource = undefined;
        try {
            fs.mkdirSync(this.storageFolder, { recursive: true });
            let saveUpdated = this.readSaveFromDisk(syncedBackup);
            saveUpdated = this.validateSave() || saveUpdated;

            // Keep the untouched original before any migration/repair or recovery.
            if (!this.readOnly && saveUpdated && this.diskSnapshot !== null && this.diskSnapshot !== undefined) {
                this.archiveOriginal('before-repair', this.diskSnapshot);
            }
            this.writeBlocked = false;
            this.lastError = undefined;
            if (!this.readOnly && saveUpdated && !this.saveGame()) {
                // A busy writer/initializing lock is temporary, not corrupt
                // data. Keep the validated state dirty and retry without
                // aborting activation. Actual I/O/conflict errors still stop.
                if (this.lastError) { throw new Error(this.lastError); }
            }
        } catch (err) {
            this.save = previousSave;
            this.writeBlocked = true;
            throw err;
        }
    }

    private validateSave(): boolean {
        if (typeof this.save.version !== 'number') { this.save.version = SAVE_VERSION; }
        // Evaluate every validator, even when an earlier one changed a field.
        return [
            this.validateMoney(), this.validatePets(), this.validateDecoration(),
            this.validatePlants(), this.validateInventory(), this.validateMeta(), this.validateProgress(),
        ].some(Boolean);
    }

    /** Reads and parses save.json. Returns true when the save needs rewriting. */
    private readSaveFromDisk(syncedBackup?: string): boolean {
        this.diskSnapshot = readOptional(this.savePath);
        let loadError: unknown;
        if (this.diskSnapshot !== null) {
            try {
                this.save = parseSave(this.diskSnapshot);
                return false;
            } catch (e) {
                // Never downgrade a newer save, even when an older backup exists.
                if (e instanceof SaveVersionError) { throw e; }
                loadError = e;
                log('Failed to load save file:', e);
            }
        }

        let foundRecoveryFile = false;
        for (const candidate of [`${this.savePath}.bak`, `${this.savePath}.session.bak`, `${this.savePath}.tmp`]) {
            try {
                const json = readOptional(candidate);
                if (json === null) { continue; }
                foundRecoveryFile = true;
                this.save = parseSave(json);
                this.recoverySource = candidate;
                return true;
            } catch (err) {
                foundRecoveryFile = true;
                if (err instanceof SaveVersionError) { throw err; }
                log(`Cannot recover ${candidate}:`, err);
            }
        }
        // Never replace an unreadable local save with potentially older synced data.
        if (loadError) { throw loadError; }
        if (foundRecoveryFile) { throw new Error('Local save backups exist but could not be read; refusing to start a new game'); }

        this.save = new Save();
        const legacy = readOptional(path.join(this.storageFolder, 'pets.json'));
        if (legacy !== null) {
            const pets: unknown = JSON.parse(legacy);
            if (!Array.isArray(pets)) { throw new Error('Invalid legacy pets.json; original file preserved'); }
            this.save.pets = pets;
            this.recoverySource = 'pets.json';
        } else if (syncedBackup !== undefined) {
            this.save = parseSave(syncedBackup);
            this.recoverySource = 'Settings Sync';
        }
        return true;
    }

    private validateMoney(): boolean {
        if (typeof this.save.money !== 'number' || !Number.isFinite(this.save.money) || this.save.money < 0) {
            this.save.money = 0;
            return true;
        }
        if (this.save.money > MAX_MONEY) {
            this.save.money = MAX_MONEY;
            return true;
        }
        return false;
    }

    private validatePets(): boolean {
        let updated = false;

        if (!Array.isArray(this.save.pets)) {
            this.save.pets = [];
            return true;
        }
        const validPets = this.save.pets.filter(
            (p): p is Pet => isPlainObject(p) && typeof p.name === 'string' && typeof p.specie === 'string',
        );
        if (validPets.length !== this.save.pets.length) {
            this.save.pets = validPets;
            updated = true;
        }
        // The configured limit applies to new additions, never existing pets.

        for (const pet of this.save.pets) {
            if (this.validatePet(pet)) { updated = true; }
        }
        return updated;
    }

    /** Repairs a single pet's fields in place. Returns true when anything changed. */
    private validatePet(pet: Pet): boolean {
        let updated = false;

        // Migrate the misspelled Hisuian Zorua species name from old saves
        if (pet.specie === 'Zorua hisiuan') {
            pet.specie = 'Zorua Hisuian';
            updated = true;
        }

        // Initialize HP/Stamina for pets that don't have them yet,
        // and clamp to the current max (in case level changed)
        const candyFed = Math.min(MAX_CANDY_FED, toNonNegativeInt(pet.candyFed));
        if (pet.candyFed !== undefined && pet.candyFed !== candyFed) {
            pet.candyFed = candyFed;
            updated = true;
        }
        const maxHp = getMaxHp(pet);
        const maxStamina = getMaxStamina(pet);
        if (typeof pet.hp !== 'number' || !Number.isFinite(pet.hp) || pet.hp <= 0) { pet.hp = maxHp; updated = true; }
        if (typeof pet.stamina !== 'number' || !Number.isFinite(pet.stamina) || pet.stamina <= 0) { pet.stamina = maxStamina; updated = true; }
        if (pet.hp > maxHp) { pet.hp = maxHp; updated = true; }
        if (pet.stamina > maxStamina) { pet.stamina = maxStamina; updated = true; }

        // Initialize friendship for pets that don't have it yet (neutral range 50–99)
        if (typeof pet.friendship !== 'number' || !Number.isFinite(pet.friendship)) {
            pet.friendship = 50 + Math.floor(Math.random() * 50);
            updated = true;
        }
        // Clamp friendship to [0, 255]
        if (pet.friendship < 0) { pet.friendship = 0; updated = true; }
        if (pet.friendship > 255) { pet.friendship = 255; updated = true; }

        // Validate heldItem (must be string or undefined)
        if (pet.heldItem !== undefined && typeof pet.heldItem !== 'string') {
            pet.heldItem = undefined;
            updated = true;
        }
        return updated;
    }

    /** Drops malformed decoration entries so indices stay aligned with the webview. */
    private validateDecoration(): boolean {
        let updated = false;

        if (!Array.isArray(this.save.decoration)) {
            this.save.decoration = [];
            return true;
        }
        const validDecor = this.save.decoration.filter(
            (d): d is Decoration => isPlainObject(d)
                && typeof d.category === 'string' && typeof d.name === 'string'
                && typeof d.x === 'number' && Number.isFinite(d.x)
                && typeof d.y === 'number' && Number.isFinite(d.y),
        );
        if (validDecor.length !== this.save.decoration.length) {
            this.save.decoration = validDecor;
            updated = true;
        }
        // Migrate typo'd preset names persisted by older versions
        for (const decor of this.save.decoration) {
            if (decor.category === 'DECOR_PLANTS' && DECOR_PLANTS_NAME_FIXES[decor.name]) {
                decor.name = DECOR_PLANTS_NAME_FIXES[decor.name];
                updated = true;
            }
        }
        return updated;
    }

    /** Drops malformed/unknown plant entries so indices stay aligned with the webview. */
    private validatePlants(): boolean {
        let updated = false;

        if (!Array.isArray(this.save.plants)) {
            this.save.plants = [];
            return true;
        }
        const validPlants = this.save.plants.filter(
            (p): p is PlantInstance => isPlainObject(p)
                && typeof p.plantId === 'string' && KNOWN_PLANT_IDS.has(p.plantId)
                && typeof p.x === 'number' && Number.isFinite(p.x)
                && typeof p.y === 'number' && Number.isFinite(p.y),
        );
        if (validPlants.length !== this.save.plants.length) {
            this.save.plants = validPlants;
            updated = true;
        }
        for (const plant of this.save.plants) {
            const maxPhase = PlantTypes.find(p => p.id === plant.plantId)!.growthHours.length - 1;
            const phase = Math.min(maxPhase, toNonNegativeInt(plant.phase));
            if (plant.phase !== phase) {
                plant.phase = phase;
                updated = true;
            }
            if (typeof plant.phaseStartTime !== 'string' || Number.isNaN(new Date(plant.phaseStartTime).getTime())) {
                plant.phaseStartTime = new Date().toISOString();
                updated = true;
            }
            if (plant.mulch !== undefined && !VALID_MULCH_IDS.has(plant.mulch)) {
                plant.mulch = undefined;
                plant.mulchAppliedAt = undefined;
                updated = true;
            }
        }
        return updated;
    }

    private validateInventory(): boolean {
        let updated = false;

        if (!isPlainObject(this.save.inventory)) {
            this.save.inventory = defaultInventory();
            return true;
        }
        // Ensure all values are non-negative numbers
        for (const key of Object.keys(this.save.inventory)) {
            const count = toNonNegativeInt(this.save.inventory[key]);
            if (this.save.inventory[key] !== count) {
                this.save.inventory[key] = count;
                updated = true;
            }
        }
        return updated;
    }

    /** Validates autoFeed, streak, and telemetry. */
    private validateMeta(): boolean {
        let updated = false;

        if (typeof this.save.autoFeed !== 'boolean') {
            this.save.autoFeed = false;
            updated = true;
        }

        // Validate streak (merge with defaults and sanitize each field - an
        // incomplete streak object would otherwise produce NaN on increment)
        if (!isPlainObject(this.save.streak)) {
            this.save.streak = defaultStreak();
            updated = true;
        } else {
            const raw = this.save.streak as Record<string, unknown>;
            const sanitized = {
                currentStreak: toNonNegativeInt(raw.currentStreak),
                lastClaimDate: typeof raw.lastClaimDate === 'string' ? raw.lastClaimDate : '',
                longestStreak: toNonNegativeInt(raw.longestStreak),
                totalRewardsClaimed: toNonNegativeInt(raw.totalRewardsClaimed),
            };
            if (sanitized.currentStreak !== raw.currentStreak
                || sanitized.lastClaimDate !== raw.lastClaimDate
                || sanitized.longestStreak !== raw.longestStreak
                || sanitized.totalRewardsClaimed !== raw.totalRewardsClaimed) {
                updated = true;
            }
            this.save.streak = sanitized;
        }

        // Validate telemetry
        if (!isPlainObject(this.save.telemetry)) {
            this.save.telemetry = defaultTelemetry();
            updated = true;
        } else {
            const raw = this.save.telemetry;
            const clean = defaultTelemetry();
            for (const key of ['candyFed', 'wildPokemonCaught', 'decorationsPlaced', 'goldEarned', 'goldSpent', 'sessionsCount'] as const) {
                clean[key] = toNonNegativeInt(raw[key]);
            }
            for (const key of ['pokemonAdded', 'pokemonEvolved'] as const) {
                clean[key] = isPlainObject(raw[key])
                    ? Object.fromEntries(Object.entries(raw[key]).map(([name, count]) => [name, toNonNegativeInt(count)])) : {};
            }
            clean.lastSessionDate = typeof raw.lastSessionDate === 'string' ? raw.lastSessionDate : '';
            if (JSON.stringify(clean) !== JSON.stringify(raw)) { updated = true; }
            this.save.telemetry = clean;
        }
        return updated;
    }

    /**
     * Validates achievement progress & calendar data. A save from an older
     * version gets progress initialized silently (seeded from telemetry so
     * long-time players get a head start); malformed data is repaired.
     */
    private validateProgress(): boolean {
        let updated = false;

        if (!isPlainObject(this.save.progress)) {
            // Older save - initialize silently and seed lifetime counters
            // from the telemetry the player may already have accumulated.
            const t = isPlainObject(this.save.telemetry) ? this.save.telemetry : undefined;
            this.save.progress = defaultProgress();
            this.save.progress.counters = {
                candyFed: toNonNegativeInt(t?.candyFed),
                wildCaught: toNonNegativeInt(t?.wildPokemonCaught),
                decorPlaced: toNonNegativeInt(t?.decorationsPlaced),
                goldEarnedTotal: toNonNegativeInt(t?.goldEarned),
                goldSpentTotal: toNonNegativeInt(t?.goldSpent),
            };
        } else {
            const p = this.save.progress as Record<string, unknown>;
            for (const field of ['counters', 'formsOwned', 'unlocked'] as const) {
                if (!isPlainObject(p[field])) {
                    p[field] = {};
                    updated = true;
                }
            }
            for (const key of Object.keys(this.save.progress.counters)) {
                const value = this.save.progress.counters[key];
                if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
                    this.save.progress.counters[key] = 0;
                    updated = true;
                }
            }
            // Unknown unlocked/formsOwned keys would inflate collection and
            // completionist metrics (hand-edited or future-version saves)
            for (const id of Object.keys(this.save.progress.unlocked)) {
                if (!KNOWN_ACHIEVEMENT_IDS.has(id) || typeof this.save.progress.unlocked[id] !== 'string') {
                    delete this.save.progress.unlocked[id];
                    updated = true;
                }
            }
            for (const form of Object.keys(this.save.progress.formsOwned)) {
                if (!KNOWN_FORM_NAMES.has(form)) {
                    delete this.save.progress.formsOwned[form];
                    updated = true;
                }
            }
        }

        if (!isPlainObject(this.save.calendar)) {
            // Older save - initialize silently
            this.save.calendar = defaultCalendar();
        } else {
            if (typeof this.save.calendar.month !== 'string') {
                this.save.calendar.month = '';
                updated = true;
            }
            if (!Array.isArray(this.save.calendar.claimedDays)) {
                this.save.calendar.claimedDays = [];
                updated = true;
            } else {
                const validDays = [...new Set(this.save.calendar.claimedDays
                    .filter((d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 31))];
                if (validDays.length !== this.save.calendar.claimedDays.length) {
                    this.save.calendar.claimedDays = validDays;
                    updated = true;
                }
            }
        }

        return updated;
    }

    private atomicWrite(file: string, json: string): void {
        const tmpPath = `${file}.${randomUUID()}.tmp`;
        try {
            fs.writeFileSync(tmpPath, json, { encoding: 'utf8', flag: 'wx', flush: true });
            fs.renameSync(tmpPath, file);
        } finally {
            // Only our own temporary file is eligible for cleanup.
            try { fs.unlinkSync(tmpPath); } catch { /* already renamed, or write failed */ }
        }
    }

    private archiveOriginal(reason: string, json: string): void {
        const file = path.join(this.storageFolder, `save.${reason}.${Date.now()}.${randomUUID()}.json`);
        this.atomicWrite(file, json);
    }

    private reportSaveError(err: unknown): void {
        const message = err instanceof Error ? err.message : String(err);
        log('Failed to write save file:', err);
        if (message !== this.lastError) { this.onSaveError?.(message); }
        this.lastError = message;
    }

    /** Serializes writers and refuses stale or externally modified saves. */
    private writeToDisk(): boolean {
        if (this.readOnly || this.writeBlocked) { return false; }
        const lockPath = `${this.savePath}.lock`;
        const guard = new SaveLock(`${this.savePath}.guard`);
        try {
            fs.mkdirSync(this.storageFolder, { recursive: true });
            if (!guard.tryAcquire()) {
                this.scheduleSave();
                return false;
            }
            // Compatibility with the previous release's file lock. The guard
            // serializes reclaimers; never remove an alive/unknown owner's lock.
            checkLegacyLock(lockPath);
            const current = readOptional(this.savePath);
            if (current !== (this.diskSnapshot ?? null)) {
                this.writeBlocked = true;
                throw new Error('Save changed outside this window. Export your current progress if needed, then use Reload save file. The disk save was not overwritten.');
            }
            const json = JSON.stringify(this.save, null, 4);
            if (current !== null && current !== json) {
                // A corrupt original has already been archived by loadGame;
                // never rotate that corruption over a good recovery copy.
                let valid = false;
                try { parseSave(current); valid = true; } catch { /* preserve recovery copies */ }
                if (valid) {
                    if (!this.sessionBackupMade) {
                        this.atomicWrite(`${this.savePath}.session.bak`, current);
                        this.sessionBackupMade = true;
                    }
                    this.atomicWrite(`${this.savePath}.bak`, current);
                }
            }
            if (current !== json) { this.atomicWrite(this.savePath, json); }
            this.diskSnapshot = json;
            this.dirty = false;
            this.lastError = undefined;
            return true;
        } catch (e) {
            this.reportSaveError(e);
            return false;
        } finally {
            try { guard.release(); } catch (err) { log('Could not release save guard:', err); }
        }
    }

    /**
     * Writes the current save state to disk immediately. Use for critical saves
     * (shutdown, import). Returns false when the write failed.
     */
    public saveGame(): boolean {
        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;
        this.dirty = true;
        return this.writeToDisk();
    }

    /** Schedules a debounced save. Multiple rapid calls coalesce into a single disk write. */
    public scheduleSave(): void {
        if (this.readOnly) { return; }
        this.dirty = true;
        if (this.saveTimer !== undefined) { return; }
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            this.writeToDisk();
        }, SaveManager.SAVE_DELAY_MS);
    }

    /** Flushes any pending debounced save to disk immediately. */
    public flushSave(): boolean {
        return this.dirty ? this.saveGame() : !this.writeBlocked;
    }

    /** Only successfully persisted, still-current data may replace the synced copy. */
    public getBackupJson(): string | undefined {
        if (this.readOnly || this.writeBlocked || this.dirty || !this.diskSnapshot) { return undefined; }
        try {
            if (readOptional(this.savePath) !== this.diskSnapshot) { return undefined; }
            return JSON.stringify(JSON.parse(this.diskSnapshot));
        } catch (err) { log('Could not read save for Settings Sync:', err); return undefined; }
    }

    /** Keep a permanent pre-import copy, and roll back memory on write failure. */
    public replaceSave(replacement: Save): boolean {
        if (this.readOnly) { return false; }
        if (!this.flushSave()) { return false; }
        try {
            if (this.diskSnapshot) { this.archiveOriginal('before-import', this.diskSnapshot); }
        } catch (err) { this.reportSaveError(err); return false; }
        const previous = this.save;
        this.save = replacement;
        try {
            this.validateSave();
            if (this.saveGame()) { return true; }
        } catch (err) { this.reportSaveError(err); }
        this.save = previous;
        this.cancelPendingSave();
        return false;
    }

    /**
     * Discards any pending debounced save WITHOUT writing. Use before
     * re-reading the file from disk (e.g. "Reload save file"), where a flush
     * would clobber external edits with stale in-memory state.
     */
    public cancelPendingSave(): void {
        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;
        this.dirty = false;
    }

    public hasDiskChanged(): boolean {
        return readOptional(this.savePath) !== this.diskSnapshot;
    }

    /** Adds a pet if under the limit. Returns true on success. */
    public addPet(pet: Pet): boolean {
        if (this.save.pets.length >= this.maxPokemon) {
            return false;
        }

        this.save.pets.push(pet);
        this.scheduleSave();
        return true;
    }

    /** Removes the pet at the given index. Returns the removed pet or undefined. */
    public removePet(index: number): Pet | undefined {
        if (index < 0 || index >= this.save.pets.length) {
            return undefined;
        }

        const [removed] = this.save.pets.splice(index, 1);
        this.scheduleSave();
        return removed;
    }

    /** Updates the money balance (clamped to [0, MAX_MONEY]) and saves. */
    public updateMoney(amount: number): void {
        this.save.money = Math.min(MAX_MONEY, Math.max(0, amount));
        this.scheduleSave();
    }

    /** Updates a consumable count in the inventory and saves. */
    public updateInventory(consumableId: string, amount: number): void {
        this.save.inventory[consumableId] = Math.max(0, amount);
        // Clean up zero entries
        if (this.save.inventory[consumableId] === 0) {
            delete this.save.inventory[consumableId];
        }
        this.scheduleSave();
    }

    /** Gets the count of a specific consumable. */
    public getConsumableCount(consumableId: string): number {
        return this.save.inventory[consumableId] ?? 0;
    }

    /** Adds a decoration and saves. */
    public addDecor(decor: Decoration): void {
        this.save.decoration.push(decor);
        this.scheduleSave();
    }

    /** Moves a decoration to a new position and saves. */
    public moveDecor(index: number, x: number, y: number): void {
        const decoration = this.save.decoration[index];
        if (decoration) {
            decoration.x = x;
            decoration.y = y;
            this.scheduleSave();
        }
    }

    /** Removes the decoration at the given index and saves. */
    public removeDecor(index: number): void {
        if (index < 0 || index >= this.save.decoration.length) { return; }
        this.save.decoration.splice(index, 1);
        this.scheduleSave();
    }

    /** Adds a plant and saves. */
    public addPlant(plant: PlantInstance): void {
        this.save.plants.push(plant);
        this.scheduleSave();
    }

    /** Moves a plant to a new position and saves. */
    public movePlant(index: number, x: number, y: number): void {
        const plant = this.save.plants[index];
        if (plant) {
            plant.x = x;
            plant.y = y;
            this.scheduleSave();
        }
    }

    /** Removes the plant at the given index and saves. */
    public removePlant(index: number): void {
        if (index < 0 || index >= this.save.plants.length) { return; }
        this.save.plants.splice(index, 1);
        this.scheduleSave();
    }

    /**
     * Advances a plant's phase and resets its phase start time.
     * Pass `phaseStartTime` to preserve leftover growth time when a phase
     * boundary was crossed between ticks; defaults to now.
     */
    public updatePlantPhase(index: number, phase: number, phaseStartTime?: string): void {
        const plant = this.save.plants[index];
        if (plant) {
            plant.phase = phase;
            plant.phaseStartTime = phaseStartTime ?? new Date().toISOString();
            this.scheduleSave();
        }
    }

    /** Updates a pet's HP and/or stamina values. */
    public updatePetStats(index: number, hp: number, stamina: number): void {
        const pet = this.save.pets[index];
        if (!pet) { return; }
        pet.hp = Math.max(0, hp);
        pet.stamina = Math.max(0, stamina);
        this.scheduleSave();
    }
}
