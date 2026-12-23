import type * as utils from '@iobroker/adapter-core';
import type { AckingMessageSender, AckResult, AgentMessageSender, GrpcClient } from './grpc-client';

/** Where led_brightness sits in the satellite control of each generation (hannah-proto#27). */
const LED_BRIGHTNESS_FIELD = 10;
const LED_BRIGHTNESS_MESSAGE_TYPES = ['hannah.v1.AgentSatelliteControl', 'hannah.v2.AgentSatelliteControl'];

/**
 * Whether Core knows `AgentSatelliteControl.led_brightness`, judged from the AgentAck of a
 * satellite control (hannah-proto#16). Core guarantees that every field it doesn't report as
 * unknown is also evaluated, so an ack without the field means "supported". A Core too old to
 * send an AgentAck at all can't know the field either. null = no verdict (disconnected).
 *
 * @param result - Outcome of sendWithAck() for a satellite control with led_brightness
 */
export function ledBrightnessSupported(result: AckResult): boolean | null {
    switch (result.kind) {
        case 'ack':
            return !result.ack.unknownFields.some(
                u =>
                    LED_BRIGHTNESS_MESSAGE_TYPES.includes(u.messageType) &&
                    u.fieldNumbers.includes(LED_BRIGHTNESS_FIELD),
            );
        case 'timeout':
            return false;
        case 'disconnected':
            return null;
    }
}

/**
 * Replaces characters forbidden in ioBroker object IDs with underscores.
 *
 * @param name - Raw name to turn into a valid object ID segment
 */
export function sanitizeId(name: string): string {
    return name.replace(/[^a-zA-Z0-9_,-]/g, '_');
}

/**
 * Canonical, case-insensitive key for a room's object-tree path. Two raw room
 * strings that only differ by case or letter-vs-underscore formatting (e.g.
 * "Leonie Schlafzimmer" vs "leonie_schlafzimmer") must resolve to the exact
 * same physical path — sanitizeId() alone preserves case, which previously
 * let such a pair fork into two separate, both-valid object trees for the
 * same satellite (GitHub #96). The human-readable form still gets shown via
 * roomNames/the folder's `name`; this key is for path construction only.
 *
 * @param name - Raw room name as reported by Hannah Core
 */
function roomPathKey(name: string): string {
    return sanitizeId(name).toLowerCase();
}

/**
 * Manages satellite states under hannah.<instance>.satellites.rooms.<room>.
 * Functions (announcement, dnd, mute, volume, speaking, …) live primarily on the
 * satellite (hannah#56) — a satellite is required to have a room, but the room
 * itself is conceptually just another (mandatory) grouping. Room-level announcement/
 * announcementSsml/announcementRephrase/dnd/mute are kept as a broadcast convenience
 * (UX decision): writing them fans out to every satellite currently in that room, see
 * onStateChange. anyOnline aggregates per-satellite online state.
 */
export class SatelliteWatcher {
    private adapter: utils.AdapterInstance;
    private send: AgentMessageSender;
    private getGrpc: () => GrpcClient | null;
    private deviceRooms: Map<string, string> = new Map(); // deviceId.lower → room
    private roomNames: Map<string, string> = new Map(); // roomPathKey(room) → original room
    private deviceToObjectKey: Map<string, string> = new Map(); // deviceId.lower → objectKey (== deviceId since v0.34)
    private objectKeyToDeviceId: Map<string, string> = new Map(); // objectKey.lower → deviceId
    private sendWithAck: AckingMessageSender | undefined;
    /** Whether the connected Core knows led_brightness; null = not known yet (this connection). */
    private coreKnowsLedBrightness: boolean | null = null;
    private ledBrightnessUnsupportedLogged = false;

    /**
     * @param adapter - ioBroker adapter instance
     * @param send - Sends AgentMessage frames to Hannah Core via gRPC
     * @param getGrpc - Lazy getter for the gRPC client (resolves after construction)
     * @param sendWithAck - Like send, but resolves with Core's AgentAck; used to find out whether Core knows led_brightness
     */
    constructor(
        adapter: utils.AdapterInstance,
        send: AgentMessageSender,
        getGrpc: () => GrpcClient | null,
        sendWithAck?: AckingMessageSender,
    ) {
        this.adapter = adapter;
        this.send = send;
        this.getGrpc = getGrpc;
        this.sendWithAck = sendWithAck;
    }

    /**
     * Forget what is known about the connected Core: a new connection may be to a Core with
     * another version.
     */
    resetCoreSupport(): void {
        this.coreKnowsLedBrightness = null;
        this.ledBrightnessUnsupportedLogged = false;
    }

    /**
     * Sends a new LED ring brightness to Core. The first write on a connection waits for the
     * AgentAck to learn whether Core knows the field; a Core that doesn't gets one log line, not
     * one per write (hannah-proto#27).
     *
     * @param room - Room the satellite is in (raw name)
     * @param deviceId - Satellite device ID
     * @param percent - Brightness in percent (0–100)
     */
    private async _sendLedBrightness(room: string, deviceId: string, percent: number): Promise<void> {
        const msg = { satelliteControl: { room, deviceId, ledBrightness: percent } };
        if (this.coreKnowsLedBrightness === false) {
            this.adapter.log.debug(`[satellites] led_brightness for '${deviceId}' not sent — Core doesn't support it`);
            return;
        }
        if (this.coreKnowsLedBrightness === true || !this.sendWithAck) {
            this.send(msg);
            return;
        }
        const supported = ledBrightnessSupported(await this.sendWithAck(msg));
        if (supported === null) {
            return;
        }
        this.coreKnowsLedBrightness = supported;
        if (!supported && !this.ledBrightnessUnsupportedLogged) {
            this.ledBrightnessUnsupportedLogged = true;
            this.adapter.log.warn(
                '[satellites] Hannah Core does not support the LED brightness yet — update Core to change it from ioBroker.',
            );
        }
    }

    /**
     * Removes a satellite's object subtree from a given room. If it was the last
     * satellite (device) in that room, the room container — including the shared
     * room-level states (dnd, announcement, …) — is removed too, so empty rooms
     * don't linger in the object database forever.
     *
     * Does NOT touch deviceRooms/deviceToObjectKey/objectKeyToDeviceId — callers
     * that are moving/removing the device update those themselves right after.
     *
     * @param objectKey - Satellite device ID (raw, unsanitized)
     * @param room - Room to remove the satellite's subtree from (raw name)
     * @returns true if the (now empty) room container was also removed
     */
    private async _removeSatelliteSubtree(objectKey: string, room: string): Promise<boolean> {
        const roomBase = `satellites.rooms.${roomPathKey(room)}`;
        const satBase = `${roomBase}.${sanitizeId(objectKey)}`;

        await this.adapter.delObjectAsync(satBase, { recursive: true });

        // Remove the room container only if no satellite (device) remains in it.
        // Room-level states are not of type 'device', so they don't count.
        const prefix = `${this.adapter.namespace}.${roomBase}.`;
        const remaining = await this.adapter.getForeignObjectsAsync(`${prefix}*`, 'device');
        if (Object.keys(remaining ?? {}).length === 0) {
            await this.adapter.delObjectAsync(roomBase, { recursive: true });
            this.roomNames.delete(roomPathKey(room));
            return true;
        }
        return false;
    }

    /**
     * Deletes a satellite's full object tree. If it was the last satellite
     * (device) in its room, the room container — including the shared
     * room-level states (dnd, announcement, …) — is removed too, so empty
     * rooms don't linger in the object database forever.
     *
     * @param objectKey - Satellite device ID (raw, unsanitized)
     * @param room - Room the satellite is assigned to (raw name)
     * @returns true if the (now empty) room container was also removed
     */
    async deleteSatellite(objectKey: string, room: string): Promise<boolean> {
        const removedRoom = await this._removeSatelliteSubtree(objectKey, room);
        const deviceId = this.objectKeyToDeviceId.get(objectKey.toLowerCase()) ?? objectKey;
        this.deviceRooms.delete(deviceId.toLowerCase());
        this.deviceToObjectKey.delete(deviceId.toLowerCase());
        this.objectKeyToDeviceId.delete(objectKey.toLowerCase());
        return removedRoom;
    }

    /**
     * Called when Hannah pushes a satellite registered/gone event, or on
     * initial connect when existing satellites are fetched via GetSatellites.
     *
     * @param deviceId - Satellite device ID (human-readable, used as display name)
     * @param room - Room the satellite is assigned to
     * @param address - UDP address (IP:port); IP is stored as satellite state
     * @param online - true = registered, false = gone
     * @param volume - Current volume level (0–100), if reported
     * @param mute - Current mute state, if reported
     * @param dnd - Current do-not-disturb state, if reported
     * @param displayName - Optional satellite display name (for object naming); falls back to deviceId if not provided
     * @param lastSeen - UTC timestamp (Core DB format) of the last time this satellite was seen, if known
     * @param roomMismatch - true if the satellite is currently reporting a different room than assigned
     * @param ownerDisplayName - Display name of the Person (User) this satellite is assigned to, if any (#31)
     * @param ledBrightness - Current LED ring brightness (0–100 percent), if reported
     */
    async handleSatelliteUpdate(
        deviceId: string,
        room: string,
        address: string,
        online: boolean,
        volume?: number,
        mute?: boolean,
        dnd?: boolean,
        displayName?: string,
        lastSeen?: string,
        roomMismatch?: boolean,
        ownerDisplayName?: string,
        ledBrightness?: number,
    ): Promise<void> {
        const objectKey = deviceId;

        if (!room && !online) {
            // Gone event without room info — find and clear the satellite's online states
            this.adapter.log.info(`[satellites] Satellite gone: ${deviceId}`);
            const storedKey = this.deviceToObjectKey.get(deviceId.toLowerCase()) ?? deviceId;
            await this._setSatelliteOnline(storedKey, '', false);
            return;
        }
        if (!room && online) {
            this.adapter.log.warn(`[satellites] Satellite ${deviceId} has no room assigned — skipping state creation`);
            return;
        }
        if (online) {
            const prevRoom = this.deviceRooms.get(deviceId.toLowerCase());
            const prevObjectKey = this.deviceToObjectKey.get(deviceId.toLowerCase());
            if (prevRoom && prevObjectKey && roomPathKey(prevRoom) !== roomPathKey(room)) {
                await this._removeSatelliteSubtree(prevObjectKey, prevRoom);
                this.adapter.log.info(
                    `[satellites] ${deviceId} moved from room '${prevRoom}' to '${room}' — cleaned up old path.`,
                );
            }
            this.deviceRooms.set(deviceId.toLowerCase(), room);
            this.deviceToObjectKey.set(deviceId.toLowerCase(), objectKey);
            this.objectKeyToDeviceId.set(objectKey.toLowerCase(), deviceId);
            this.roomNames.set(roomPathKey(room), room);
        } else {
            const prevRoom = this.deviceRooms.get(deviceId.toLowerCase());
            const prevKey = this.deviceToObjectKey.get(deviceId.toLowerCase());
            // An offline event can arrive with a differently-formatted room string than
            // the satellite was last online with (e.g. a display-name fallback used while
            // disconnected vs. the live technical room value) — without this, the code
            // below unconditionally creates a new tree under `room` while the old one
            // under `prevRoom` is orphaned, since this branch never used to clean up (#96).
            if (prevRoom && prevKey && roomPathKey(prevRoom) !== roomPathKey(room)) {
                await this._removeSatelliteSubtree(prevKey, prevRoom);
                this.adapter.log.info(
                    `[satellites] ${deviceId} went offline reporting room '${room}' (was '${prevRoom}') — cleaned up old path.`,
                );
            }
            this.deviceRooms.delete(deviceId.toLowerCase());
            this.deviceToObjectKey.delete(deviceId.toLowerCase());
            if (prevKey) {
                this.objectKeyToDeviceId.delete(prevKey.toLowerCase());
            }
        }
        await this._ensureRoomStates(room);
        await this._ensureSatelliteStates(objectKey, room, displayName || deviceId);
        await this._setSatelliteOnline(objectKey, room, online);
        if (online && address) {
            const ip = address.split(':')[0];
            await this.adapter.setState(`satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}.address`, {
                val: ip,
                ack: true,
            });
        }
        if (volume !== undefined) {
            await this.adapter.setState(`satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}.volume`, {
                val: volume,
                ack: true,
            });
        }
        if (mute !== undefined) {
            await this.adapter.setState(`satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}.mute`, {
                val: mute,
                ack: true,
            });
        }
        if (dnd !== undefined) {
            await this.adapter.setState(`satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}.dnd`, {
                val: dnd,
                ack: true,
            });
        }
        if (ledBrightness !== undefined) {
            await this.adapter.setState(
                `satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}.led_brightness`,
                { val: ledBrightness, ack: true },
            );
        }
        if (lastSeen !== undefined) {
            await this.adapter.setState(`satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}.last_seen`, {
                val: lastSeen,
                ack: true,
            });
        }
        if (roomMismatch !== undefined) {
            await this.adapter.setState(
                `satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}.room_mismatch`,
                {
                    val: roomMismatch,
                    ack: true,
                },
            );
        }
        if (ownerDisplayName !== undefined) {
            await this.adapter.setState(`satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}.owner`, {
                val: ownerDisplayName,
                ack: true,
            });
        }
        if (online) {
            this.adapter.log.debug(`[satellites] Satellite online: ${deviceId} in room '${room}'`);
        } else {
            this.adapter.log.debug(`[satellites] Satellite offline: ${deviceId} in room '${room}'`);
        }
        await this._updateAnyOnline(room);
    }

    /**
     * Called when Hannah pushes a satellite.firmware event.
     *
     * @param deviceId - Satellite device ID
     * @param version - Firmware version string
     * @param updateAvailable - true = newer version pending, false = current version report
     */
    async handleFirmwareEvent(deviceId: string, version: string, updateAvailable?: boolean): Promise<void> {
        const room = this.deviceRooms.get(deviceId.toLowerCase());
        if (!room) {
            this.adapter.log.debug(`[satellites] firmware event for unknown device ${deviceId} — ignored`);
            return;
        }
        const objectKey = this.deviceToObjectKey.get(deviceId.toLowerCase()) ?? deviceId;
        const base = `satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}`;
        await this.adapter.setState(`${base}.firmware_version`, { val: version, ack: true });
        if (updateAvailable !== undefined) {
            await this.adapter.setState(`${base}.update_available`, { val: updateAvailable, ack: true });
        }
        this.adapter.log.info(
            `[satellites] Firmware: ${deviceId} = ${version}${updateAvailable ? ' (update available)' : ''}`,
        );
    }

    /**
     * Called from onStateChange when a satellite-related state changes in ioBroker.
     * Forwards writable room states (dnd, mute, volume, announcement) to Hannah Core.
     *
     * @param id - State ID that changed
     * @param state - New state value, or null/undefined if deleted
     */
    onStateChange(id: string, state: ioBroker.State | null | undefined): boolean {
        if (!state || state.val === null || state.ack) {
            return false;
        }
        // Match: hannah.<instance>.satellites.rooms.<room>.<deviceId>.<key>  (per-satellite)
        const perSatMatch = id.match(
            new RegExp(
                `^${this.adapter.namespace.replace('.', '\\.')}\\.satellites\\.rooms\\.([^.]+)\\.([^.]+)\\.([^.]+)$`,
            ),
        );
        if (perSatMatch) {
            const [, roomId, objectKeyId, key] = perSatMatch;
            const originalRoom = this.roomNames.get(roomId.toLowerCase()) ?? roomId;
            const actualDeviceId = this.objectKeyToDeviceId.get(objectKeyId.toLowerCase()) ?? objectKeyId;
            if (key === 'update_now' && state.val === true) {
                void this.adapter.setState(id, { val: false, ack: true });
                void this.getGrpc()
                    ?.triggerFirmwareUpdate(actualDeviceId)
                    .then(res => {
                        this.adapter.log.info(
                            `[satellites] TriggerFirmwareUpdate ${actualDeviceId}: ${res.message ?? 'ok'}`,
                        );
                    })
                    .catch(err => {
                        this.adapter.log.warn(
                            `[satellites] TriggerFirmwareUpdate ${actualDeviceId} failed: ${err.message}`,
                        );
                    });
            } else if (key === 'restart' && state.val === true) {
                void this.adapter.setState(id, { val: false, ack: true });
                void this.getGrpc()
                    ?.triggerSatelliteRestart(actualDeviceId)
                    .then(res => {
                        this.adapter.log.info(
                            `[satellites] TriggerSatelliteRestart ${actualDeviceId}: ${res.message ?? 'ok'}`,
                        );
                    })
                    .catch(err => {
                        this.adapter.log.warn(
                            `[satellites] TriggerSatelliteRestart ${actualDeviceId} failed: ${err.message}`,
                        );
                    });
            } else if (key === 'volume' || key === 'mute' || key === 'dnd') {
                this.send({ satelliteControl: { room: originalRoom, deviceId: actualDeviceId, [key]: state.val } });
                this.adapter.log.debug(
                    `[satellites] satellite_control device='${actualDeviceId}' room='${originalRoom}' ${key}=${state.val}`,
                );
            } else if (key === 'led_brightness') {
                const percent = Number(state.val);
                if (!Number.isFinite(percent)) {
                    this.adapter.log.warn(
                        `[satellites] led_brightness of '${actualDeviceId}': '${state.val}' is not a number — ignored`,
                    );
                } else {
                    // The state is limited to 0–100, a script may still write beyond it
                    const clamped = Math.round(Math.min(100, Math.max(0, percent)));
                    void this._sendLedBrightness(originalRoom, actualDeviceId, clamped);
                    this.adapter.log.debug(
                        `[satellites] satellite_control device='${actualDeviceId}' room='${originalRoom}' led_brightness=${clamped}`,
                    );
                }
            } else if (key === 'announcement' || key === 'announcementSsml' || key === 'announcementRephrase') {
                this.send({ satelliteControl: { room: originalRoom, deviceId: actualDeviceId, [key]: state.val } });
                void this.adapter.setState(id, { val: '', ack: true });
                this.adapter.log.debug(
                    `[satellites] satellite_control device='${actualDeviceId}' room='${originalRoom}' ${key}=${state.val}`,
                );
            }
            return true;
        }

        // Match: hannah.<instance>.satellites.rooms.<room>.<key>  (room-level)
        const match = id.match(
            new RegExp(`^${this.adapter.namespace.replace('.', '\\.')}\\.satellites\\.rooms\\.([^.]+)\\.([^.]+)$`),
        );
        if (!match) {
            return false;
        }
        const roomId = match[1];
        const key = match[2];
        const originalRoom = this.roomNames.get(roomId.toLowerCase()) ?? roomId;
        const writableKeys = ['dnd', 'mute', 'announcement', 'announcementSsml', 'announcementRephrase'];
        const resetKeys = ['announcement', 'announcementSsml', 'announcementRephrase'];
        if (!writableKeys.includes(key)) {
            return false;
        }
        // Broadcast-Convenience (hannah#56/#156): Funktionen leben primär am Satelliten,
        // der Adapter löst den Raum selbst zu seinen aktuell bekannten Satelliten auf und
        // sendet pro Satellit ein eigenes satelliteControl — Core sieht keinen Raum-Broadcast.
        // Ausnahme: der virtuelle "all"-Raum hat keinen eigenen deviceRooms-Eintrag (kein
        // Satellit ist ihm zugeordnet) — der Fanout unten würde für ihn also nie etwas
        // matchen. Für "all" bleibt es daher bei der alten Direktweiterleitung; Core löst
        // room == "all" selbst zu allen verbundenen Satelliten auf (siehe ensureVirtualRooms).
        if (roomId.toLowerCase() === 'all') {
            this.send({ satelliteControl: { room: 'all', deviceId: '', [key]: state.val } });
        } else {
            for (const [deviceIdLower, deviceRoom] of this.deviceRooms) {
                if (roomPathKey(deviceRoom) !== roomId.toLowerCase()) {
                    continue;
                }
                const actualDeviceId = this.deviceToObjectKey.get(deviceIdLower) ?? deviceIdLower;
                this.send({ satelliteControl: { room: deviceRoom, deviceId: actualDeviceId, [key]: state.val } });
            }
        }
        if (resetKeys.includes(key)) {
            void this.adapter.setState(id, { val: '', ack: true });
        }
        this.adapter.log.debug(
            `[satellites] satellite_control (room broadcast) room='${originalRoom}' ${key}=${state.val}`,
        );
        return true;
    }

    /**
     * Creates the static virtual "all" room used for broadcast control. Core already
     * resolves room == "all" to every connected satellite (see AgentSatelliteControl in
     * hannah.proto), so this only needs adapter-side state objects. Unlike real rooms,
     * it isn't tied to any satellite — created once at startup, never removed by
     * deleteSatellite's empty-room cleanup.
     */
    async ensureVirtualRooms(): Promise<void> {
        const base = 'satellites.rooms.all';
        await this.adapter.setObjectNotExistsAsync(base, {
            type: 'folder',
            common: { name: 'All' },
            native: {},
        });
        const states: Array<[string, ioBroker.StateCommon]> = [
            ['announcement', { name: 'Announcement', type: 'string', role: 'text', read: true, write: true, def: '' }],
            [
                'announcementSsml',
                { name: 'Announcement (SSML)', type: 'string', role: 'text', read: true, write: true, def: '' },
            ],
            [
                'announcementRephrase',
                { name: 'Announcement (LLM rephrase)', type: 'string', role: 'text', read: true, write: true, def: '' },
            ],
            ['dnd', { name: 'Do not disturb', type: 'boolean', role: 'switch', read: true, write: true, def: false }],
            [
                'mute',
                { name: 'Mute all microphones', type: 'boolean', role: 'switch', read: true, write: true, def: false },
            ],
        ];
        for (const [key, common] of states) {
            await this.adapter.setObjectNotExistsAsync(`${base}.${key}`, {
                type: 'state',
                common,
                native: {},
            });
        }
    }

    private async _ensureRoomStates(room: string): Promise<void> {
        const base = `satellites.rooms.${roomPathKey(room)}`;
        await this.adapter.setObjectNotExistsAsync(base, {
            type: 'folder',
            common: { name: `Room ${room}` },
            native: {},
        });
        const states: Array<[string, ioBroker.StateCommon]> = [
            ['announcement', { name: 'Announcement', type: 'string', role: 'text', read: true, write: true, def: '' }],
            [
                'announcementSsml',
                { name: 'Announcement (SSML)', type: 'string', role: 'text', read: true, write: true, def: '' },
            ],
            [
                'announcementRephrase',
                { name: 'Announcement (LLM rephrase)', type: 'string', role: 'text', read: true, write: true, def: '' },
            ],
            [
                'anyOnline',
                {
                    name: 'Any satellite online',
                    type: 'boolean',
                    role: 'indicator.reachable',
                    read: true,
                    write: false,
                    def: false,
                },
            ],
            [
                'unreachable',
                {
                    name: 'No satellite online',
                    type: 'boolean',
                    role: 'indicator.maintenance.unreach',
                    read: true,
                    write: false,
                    def: true,
                },
            ],
            ['dnd', { name: 'Do not disturb', type: 'boolean', role: 'switch', read: true, write: true, def: false }],
            // Broadcast-Convenience (hannah#56/#156): fächert beim Schreiben auf alle
            // Satelliten im Raum auf (siehe onStateChange) — im Gegensatz zu speaking/
            // lastTranscript (nur noch pro Satellit) bleiben announcement/announcementSsml/
            // announcementRephrase/dnd/mute bewusst auch auf Raumebene bestehen (UX-Entscheidung).
            [
                'mute',
                { name: 'Mute all microphones', type: 'boolean', role: 'switch', read: true, write: true, def: false },
            ],
        ];
        for (const [key, common] of states) {
            await this.adapter.setObjectNotExistsAsync(`${base}.${key}`, {
                type: 'state',
                common: common,
                native: {},
            });
        }
    }

    private async _ensureSatelliteStates(objectKey: string, room: string, displayName: string): Promise<void> {
        const base = `satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}`;
        await this.adapter.setObjectNotExistsAsync(base, {
            type: 'device',
            common: { name: `${displayName}` },
            native: {},
        });
        await this.adapter.extendObject(base, {
            common: { name: `${displayName}` },
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.online`, {
            type: 'state',
            common: {
                name: 'Satellite online',
                type: 'boolean',
                role: 'indicator.reachable',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        // typedetector only knows indicator.maintenance.unreach, `online` stays for existing scripts and vis
        await this.adapter.setObjectNotExistsAsync(`${base}.unreachable`, {
            type: 'state',
            common: {
                name: 'Satellite unreachable',
                type: 'boolean',
                role: 'indicator.maintenance.unreach',
                read: true,
                write: false,
                def: true,
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.address`, {
            type: 'state',
            common: {
                name: 'IP address',
                type: 'string',
                role: 'info.ip',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.last_seen`, {
            type: 'state',
            common: {
                name: 'Last seen (UTC)',
                type: 'string',
                role: 'date',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.room_mismatch`, {
            type: 'state',
            common: {
                name: 'Reports a different room than assigned',
                type: 'boolean',
                role: 'indicator.maintenance',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.owner`, {
            type: 'state',
            common: {
                name: 'Assigned Person (display name)',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.firmware_version`, {
            type: 'state',
            common: {
                name: 'Firmware version',
                type: 'string',
                role: 'info.firmware',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.update_available`, {
            type: 'state',
            common: {
                name: 'Firmware update available',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.update_now`, {
            type: 'state',
            common: {
                name: 'Update firmware now',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
                def: false,
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.restart`, {
            type: 'state',
            common: {
                name: 'Restart satellite',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
                def: false,
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.volume`, {
            type: 'state',
            common: {
                name: 'Volume (0–100)',
                type: 'number',
                role: 'level.volume',
                read: true,
                write: true,
                def: 80,
                min: 0,
                max: 100,
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.led_brightness`, {
            type: 'state',
            common: {
                name: 'LED ring brightness (0–100)',
                type: 'number',
                role: 'level.dimmer',
                unit: '%',
                read: true,
                write: true,
                def: 100,
                min: 0,
                max: 100,
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.mute`, {
            type: 'state',
            common: {
                name: 'Mute microphone',
                type: 'boolean',
                role: 'switch',
                read: true,
                write: true,
                def: false,
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.announcement`, {
            type: 'state',
            common: { name: 'Announcement', type: 'string', role: 'text', read: true, write: true, def: '' },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.announcementSsml`, {
            type: 'state',
            common: {
                name: 'Announcement (SSML)',
                type: 'string',
                role: 'text',
                read: true,
                write: true,
                def: '',
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.announcementRephrase`, {
            type: 'state',
            common: {
                name: 'Announcement (LLM rephrase)',
                type: 'string',
                role: 'text',
                read: true,
                write: true,
                def: '',
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.dnd`, {
            type: 'state',
            common: { name: 'Do not disturb', type: 'boolean', role: 'switch', read: true, write: true, def: false },
            native: {},
        });
        // Strukturell angelegt, aber aktuell unverdrahtet — weder Core noch Adapter
        // schreiben hier rein. Live-Anbindung ist ein Folgeticket (siehe #156).
        await this.adapter.setObjectNotExistsAsync(`${base}.speaking`, {
            type: 'state',
            common: {
                name: 'Hannah is speaking',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.adapter.setObjectNotExistsAsync(`${base}.lastTranscript`, {
            type: 'state',
            common: {
                name: 'Last transcript',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
    }

    /**
     * After the initial GetSatellites sync, remove any satellite device object trees that
     * Hannah Core no longer reports. Hannah is the stateful, leading system for satellites
     * (sends every known satellite via GetSatellites regardless of connection status, and
     * pushes satellite_deleted when one is actually removed) — "not reported at all" reliably
     * means genuinely gone (deleted, or Core was reinstalled without data), not just
     * transiently offline, so deleting here is correct rather than just marking offline.
     *
     * Does NOT touch deviceRooms/deviceToObjectKey/objectKeyToDeviceId — those already
     * reflect each known device's current room from the handleSatelliteUpdate() calls run
     * just before this.
     *
     * @param knownSatellites - Satellites currently reported by Hannah Core
     */
    async removeUnknownSatellites(knownSatellites: Array<{ deviceId: string; room: string }>): Promise<void> {
        const known = new Set(knownSatellites.map(s => `${roomPathKey(s.room)}.${sanitizeId(s.deviceId)}`));
        const objects = await this.adapter.getForeignObjectsAsync(
            `${this.adapter.namespace}.satellites.rooms.*.*`,
            'device',
        );
        const touchedRooms = new Set<string>();
        for (const id of Object.keys(objects)) {
            const m = id.match(/\.satellites\.rooms\.([^.]+)\.([^.]+)$/);
            if (!m) {
                continue;
            }
            const [, roomId, deviceId] = m;
            if (!known.has(`${roomId}.${deviceId}`)) {
                await this.adapter.delObjectAsync(`satellites.rooms.${roomId}.${deviceId}`, { recursive: true });
                touchedRooms.add(roomId);
                this.adapter.log.info(
                    `[satellites] Removed stale satellite (not reported by Hannah): ${deviceId} in ${roomId}`,
                );
            }
        }
        for (const roomId of touchedRooms) {
            const prefix = `${this.adapter.namespace}.satellites.rooms.${roomId}.`;
            const remaining = await this.adapter.getForeignObjectsAsync(`${prefix}*`, 'device');
            if (Object.keys(remaining ?? {}).length === 0) {
                await this.adapter.delObjectAsync(`satellites.rooms.${roomId}`, { recursive: true });
                this.roomNames.delete(roomId.toLowerCase());
            }
        }
    }

    private async _setSatelliteOnline(objectKey: string, room: string, online: boolean): Promise<void> {
        if (!room) {
            return;
        }
        const base = `satellites.rooms.${roomPathKey(room)}.${sanitizeId(objectKey)}`;
        await this.adapter.setState(`${base}.online`, { val: online, ack: true });
        await this.adapter.setState(`${base}.unreachable`, { val: !online, ack: true });
    }

    private async _updateAnyOnline(room: string): Promise<void> {
        // Read all <deviceId>.online states under this room and compute anyOnline
        const pattern = `${this.adapter.namespace}.satellites.rooms.${roomPathKey(room)}.*.online`;
        const states = await this.adapter.getForeignStatesAsync(pattern);
        const anyOnline = Object.values(states).some(s => s?.val === true);
        await this.adapter.setState(`satellites.rooms.${roomPathKey(room)}.anyOnline`, { val: anyOnline, ack: true });
        await this.adapter.setState(`satellites.rooms.${roomPathKey(room)}.unreachable`, {
            val: !anyOnline,
            ack: true,
        });
    }
}
