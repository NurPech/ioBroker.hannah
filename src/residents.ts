import type * as utils from '@iobroker/adapter-core';
import { v2 } from '@m1kad0/hannah-proto';
import agent = v2.agent;
import type { AgentMessageSender } from './grpc-client';

type ResidentType = agent.ResidentType;
const ResidentType = agent.ResidentType;
type ResidentPresenceAction = agent.ResidentPresenceAction;
const ResidentPresenceAction = agent.ResidentPresenceAction;

/**
 * Maps a ResidentPresenceAction to the single presence.{away,home,night} datapoint it
 * writes — the residents adapter guards cross-consistency between its four presence
 * datapoints itself (confirmed: writing e.g. "away" true auto-flips "home" false), so
 * only the one flag an action is actually about needs writing (hannah-proto#7, fixes
 * the combined presence.state write clobbering unrelated flags — root cause of
 * gessinger/voice/hannah#299). RESIDENT_PRESENCE_ACTION_UNSPECIFIED has no entry —
 * that's the legacy-fallback case, see handleSetResident().
 */
const RESIDENT_PRESENCE_ACTION_WRITE: Partial<Record<ResidentPresenceAction, { suffix: string; value: boolean }>> = {
    [ResidentPresenceAction.AWAY]: { suffix: 'away', value: true },
    [ResidentPresenceAction.HOME]: { suffix: 'home', value: true },
    [ResidentPresenceAction.ASLEEP]: { suffix: 'night', value: true },
    [ResidentPresenceAction.AWAKE]: { suffix: 'night', value: false },
};

const RESIDENT_PATH_SEGMENTS: Record<string, ResidentType> = {
    roomie: ResidentType.ROOMIE,
    guest: ResidentType.GUEST,
    pet: ResidentType.PET,
};

function residentTypeToSegment(type: ResidentType): string {
    switch (type) {
        case ResidentType.GUEST:
            return 'guest';
        case ResidentType.PET:
            return 'pet';
        default:
            return 'roomie';
    }
}

/**
 * Watches the residents adapter presence states and forwards changes
 * as AgentResident updates to Hannah Core.
 * Covers roomies, guests, and pets.
 */
export class ResidentsWatcher {
    private adapter: utils.AdapterInstance;
    private send: AgentMessageSender;
    private instance: string;
    private lastSent = new Map<string, number>();

    /**
     * @param adapter - ioBroker adapter instance
     * @param send - Function to send messages to Hannah Core
     * @param instance - Residents adapter instance number (e.g. "0")
     */
    constructor(adapter: utils.AdapterInstance, send: AgentMessageSender, instance: string) {
        this.adapter = adapter;
        this.send = send;
        this.instance = instance;
    }

    /**
     * The residents adapter is optional. Returns a watcher only if the configured instance
     * exists, otherwise null — Hannah Core then handles presence on its own.
     *
     * @param adapter - ioBroker adapter instance
     * @param send - Function to send messages to Hannah Core
     * @param instance - Configured residents adapter instance number, may be empty
     */
    static async create(
        adapter: utils.AdapterInstance,
        send: AgentMessageSender,
        instance: string,
    ): Promise<ResidentsWatcher | null> {
        if (!instance) {
            return null;
        }
        if (!(await adapter.getForeignObjectAsync(`system.adapter.residents.${instance}`))) {
            adapter.log.info(`[residents] residents.${instance} is not installed, no presence coupling`);
            return null;
        }
        return new ResidentsWatcher(adapter, send, instance);
    }

    /** Subscribe to all presence states under residents.<instance>.*.*.presence.state */
    async subscribe(): Promise<void> {
        const pattern = `residents.${this.instance}.*.*.presence.state`;
        await this.adapter.subscribeForeignStatesAsync(pattern);
        await this.adapter.subscribeForeignObjectsAsync(`residents.${this.instance}.*.*`);
        this.adapter.log.info(`[residents] Subscribed: ${pattern}`);
        await this._sendSnapshot();
        this.adapter.log.info(`[residents] sent snapshot`);
    }

    /**
     * Call from onForeignStateChange when a residents state changes.
     *
     * @param id - State ID that changed
     * @param state - New state value, or null/undefined if deleted
     */
    onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (!state || state.val === null) {
            return;
        }

        // Extract type and id from: residents.<instance>.<type>.<resident_id>.presence.state
        const match = id.match(/\.(roomie|guest|pet)\.([^.]+)\.presence\.state$/);
        if (!match) {
            return;
        }

        const segment = match[1];
        const residentId = match[2];
        const presenceState = typeof state.val === 'number' ? state.val : parseInt(String(state.val), 10) || 0;

        const key = `${segment}/${residentId}`;
        if (this.lastSent.get(key) === presenceState) {
            return;
        }
        this.lastSent.set(key, presenceState);

        this.send({
            residentUpdate: {
                roomieId: residentId,
                // name bewusst weggelassen (nicht ''): presence-only Update, Core soll den zuletzt
                // per Snapshot bekannten Namen nicht mit einem Leerstring überschreiben (#206).
                presenceState: presenceState,
                type: RESIDENT_PATH_SEGMENTS[segment],
            },
        });

        this.adapter.log.info(`[residents] ${key} → presence_state=${presenceState}`);
    }

    /**
     * Call from onForeignObjectChange when a residents object changes.
     *
     * @param id - State ID that changed
     */
    onObjectChange(id: string): void {
        // Only react to the resident device object itself (depth 4: residents.0.roomie.leonie),
        // not to sub-objects like residents.0.roomie.leonie.activity.focus.
        const parts = id.split('.');
        if (parts.length !== 4) {
            return;
        }
        if (
            id.startsWith(`residents.${this.instance}.roomie.`) ||
            id.startsWith(`residents.${this.instance}.guest.`) ||
            id.startsWith(`residents.${this.instance}.pet.`)
        ) {
            this.adapter.log.info(`[residents] Resident added/removed: ${id} — sending updated snapshot`);
            void this._sendSnapshot();
        }
    }

    private _getObjectName(obj: ioBroker.Object, fallback: string): string {
        const name = obj.common?.name;

        if (typeof name === 'string') {
            return name;
        }

        if (name && typeof name === 'object') {
            return name.de ?? name.en ?? Object.values(name)[0] ?? fallback;
        }

        return fallback;
    }

    /**
     * Hannah instructs the adapter to set a resident's presence state.
     * type determines the path: .roomie./.guest./.pet.
     *
     * Prefers `action` (writes only the single presence.{away,home,night} flag it names)
     * over the legacy combined `presenceState` write. `action` is only populated by Core
     * running hannah-proto compat_version 2+ (gessinger/voice/hannah#309) — an older Core
     * always sends RESIDENT_PRESENCE_ACTION_UNSPECIFIED (proto3 default), in which case
     * this falls back to the old presence.state write unchanged.
     *
     * @param residentId - Resident ID (e.g. "leonie", "hannah")
     * @param presenceState - Legacy presence value from the residents adapter (0=absent, 1=home, 2=night) — fallback only
     * @param type - ResidentType as decoded from the gRPC command (string enum, see ResidentType)
     * @param action - Which single presence flag to set; RESIDENT_PRESENCE_ACTION_UNSPECIFIED = use presenceState instead
     */
    public async handleSetResident(
        residentId: string,
        presenceState: number,
        type: ResidentType,
        action: ResidentPresenceAction = ResidentPresenceAction.RESIDENT_PRESENCE_ACTION_UNSPECIFIED,
    ): Promise<void> {
        const segment = residentTypeToSegment(type);
        const base = `residents.${this.instance}.${segment}.${residentId}.presence`;
        const write = RESIDENT_PRESENCE_ACTION_WRITE[action];
        try {
            if (write) {
                await this.adapter.setForeignStateAsync(`${base}.${write.suffix}`, { val: write.value, ack: false });
                this.adapter.log.debug(
                    `[residents] SetResident ${segment}/${residentId} → ${write.suffix}=${write.value}`,
                );
            } else {
                await this.adapter.setForeignStateAsync(`${base}.state`, { val: presenceState, ack: false });
                this.adapter.log.debug(
                    `[residents] SetResident ${segment}/${residentId} → state=${presenceState} (legacy, kein action gesetzt)`,
                );
            }
        } catch (e) {
            this.adapter.log.error(
                `[residents] SetResident failed for ${segment}/${residentId}: ${(e as Error).message}`,
            );
        }
    }

    /**
     * Hannah instructs the adapter to set a resident's mood, independent of presence.
     *
     * @param residentId - Resident ID (e.g. "leonie", "hannah")
     * @param mood - Mood value from the linked Hannah User
     * @param type - ResidentType as decoded from the gRPC command (string enum, see ResidentType)
     */
    public async handleSetResidentMood(residentId: string, mood: number, type: ResidentType): Promise<void> {
        const segment = residentTypeToSegment(type);
        const stateId = `residents.${this.instance}.${segment}.${residentId}.mood.state`;
        try {
            await this.adapter.setForeignStateAsync(stateId, { val: mood, ack: false });
            this.adapter.log.debug(`[residents] SetResidentMood ${segment}/${residentId} → ${mood}`);
        } catch (e) {
            this.adapter.log.error(`[residents] SetResidentMood failed for ${stateId}: ${(e as Error).message}`);
        }
    }

    private async _sendSnapshot(): Promise<void> {
        const patterns = [
            `residents.${this.instance}.roomie.*`,
            `residents.${this.instance}.guest.*`,
            `residents.${this.instance}.pet.*`,
        ];

        const residents: agent.AgentResident[] = [];
        let sent = 0;

        for (const pattern of patterns) {
            const objects = await this.adapter.getForeignObjectsAsync(pattern, 'device');

            for (const [id, obj] of Object.entries(objects)) {
                const parts = id.split('.');

                if (parts.length !== 4) {
                    continue;
                }

                const residentId = parts[3];
                const presenceState = await this.adapter.getForeignStateAsync(`${id}.presence.state`);
                const moodState = await this.adapter.getForeignStateAsync(`${id}.mood.state`);

                residents.push({
                    name: this._getObjectName(obj, residentId),
                    roomieId: residentId,
                    moodLevel: typeof moodState?.val === 'number' ? moodState.val : undefined,
                    type: RESIDENT_PATH_SEGMENTS[parts[2]],
                    // presence_state ist ein optional int32 (hannah-proto PROTO_VERSION 4,
                    // extra dafür eingeführt "0/weg" von "kein Wert gelesen" unterscheiden zu
                    // können) — ein fehlender/nicht-numerischer Read muss also unset bleiben,
                    // nicht auf 0 zurückfallen. Core interpretiert "unset" als "kein Update seit
                    // Prozessstart", nicht als bestätigte Abwesenheit (hannah#281).
                    presenceState: typeof presenceState?.val === 'number' ? presenceState.val : undefined,
                });
                sent++;
            }
        }

        this.send({
            sendResidents: {
                residents,
            },
        });

        this.adapter.log.info(`[residents] Snapshot: ${sent} current device states sent.`);
    }

    /** Unsubscribe from all presence states. */
    async unsubscribe(): Promise<void> {
        const pattern = `residents.${this.instance}.*.*.presence.state`;
        await this.adapter.unsubscribeForeignStatesAsync(pattern);
    }
}
