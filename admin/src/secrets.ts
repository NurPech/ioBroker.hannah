/** The secret ioBroker uses when `system.config` has none of its own (same default as the settings page). */
const DEFAULT_SECRET = 'Zgfr56gFe87jJOM';

/** Characters a password or token never contains (control characters). */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * The XOR cipher of the ioBroker admin for the `encryptedNative` fields. Encrypting and decrypting
 * are the same operation.
 *
 * @param value - The text to run through the cipher
 * @param secret - The secret of the system (`system.config` `native.secret`)
 */
export function xorSecret(value: string, secret: string = DEFAULT_SECRET): string {
    let result = '';
    for (let i = 0; i < value.length; i++) {
        result += String.fromCharCode(secret[i % secret.length].charCodeAt(0) ^ value.charCodeAt(i));
    }
    return result;
}

/**
 * Decrypts one stored `encryptedNative` value like the settings page does. A value that was entered
 * before the field became encrypted still sits in the database as plain text, and running that
 * through the cipher gives control characters. Those are never in a password or a token, so such a
 * value is taken as plain text and left as it is.
 *
 * @param stored - The value as it is stored in the instance object
 * @param secret - The secret of the system (`system.config` `native.secret`)
 */
export function decryptStored(stored: unknown, secret?: string): string {
    if (typeof stored !== 'string' || stored === '') {
        return '';
    }
    const decrypted = xorSecret(stored, secret || DEFAULT_SECRET);
    if (!CONTROL_CHARS.test(stored) && CONTROL_CHARS.test(decrypted)) {
        return stored;
    }
    return decrypted;
}

/**
 * Returns a copy of the instance `native` part with all `encryptedNative` fields decrypted.
 *
 * @param native - The `native` part of the instance object
 * @param encryptedNative - The names of the encrypted fields (`encryptedNative` of the instance object)
 * @param secret - The secret of the system (`system.config` `native.secret`)
 */
export function decryptNative(
    native: Record<string, unknown>,
    encryptedNative: string[] | undefined,
    secret?: string,
): Record<string, unknown> {
    const result = { ...native };
    for (const key of encryptedNative ?? []) {
        if (typeof result[key] === 'string') {
            result[key] = decryptStored(result[key], secret);
        }
    }
    return result;
}
