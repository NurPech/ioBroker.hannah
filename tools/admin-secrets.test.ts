import { expect } from 'chai';
import { decryptNative, decryptStored, xorSecret } from '../admin/src/secrets';

const SECRET = 'Zgfr56gFe87jJOM';

describe('admin secrets', () => {
    it('decrypts what the settings page encrypted', () => {
        const stored = xorSecret('MyWifiPassw0rd!', SECRET);

        expect(stored).to.not.equal('MyWifiPassw0rd!');
        expect(decryptStored(stored, SECRET)).to.equal('MyWifiPassw0rd!');
    });

    it('uses the default secret of ioBroker when the system has none', () => {
        expect(decryptStored(xorSecret('token-123456789'))).to.equal('token-123456789');
    });

    it('keeps a value that was entered before the field was encrypted', () => {
        expect(decryptStored('MyWifiPassw0rd!', SECRET)).to.equal('MyWifiPassw0rd!');
        expect(decryptStored('0123456789abcdef0123456789abcdef', SECRET)).to.equal('0123456789abcdef0123456789abcdef');
    });

    it('handles umlauts and other characters beyond ASCII', () => {
        expect(decryptStored(xorSecret('Müller-Straße-42', SECRET), SECRET)).to.equal('Müller-Straße-42');
        expect(decryptStored('Müller-Straße-42', SECRET)).to.equal('Müller-Straße-42');
    });

    it('turns empty and missing values into an empty string', () => {
        expect(decryptStored('', SECRET)).to.equal('');
        expect(decryptStored(undefined, SECRET)).to.equal('');
    });

    it('decrypts only the fields that are listed as encrypted', () => {
        const native = {
            satWifiSsid: 'MyNetwork',
            satWifiPass: xorSecret('MyWifiPassw0rd!', SECRET),
            satMqttPort: '1883',
            satTlsSkipVerify: false,
        };

        const result = decryptNative(native, ['satWifiPass', 'satOtaToken'], SECRET);

        expect(result).to.deep.equal({
            satWifiSsid: 'MyNetwork',
            satWifiPass: 'MyWifiPassw0rd!',
            satMqttPort: '1883',
            satTlsSkipVerify: false,
        });
        expect(native.satWifiPass).to.not.equal('MyWifiPassw0rd!');
    });
});
