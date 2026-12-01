// Tokens below were minted by PHP exactly as the Hair Journey plugin does
// (base64(json_encode) . "." . hash_hmac sha256), secret "test-secret",
// expiring in 2100, so the test proves byte-for-byte compatibility.
const WEB = 'eyJ1c2VySWQiOjQyLCJlbWFpbCI6IkFkYUBFeGFtcGxlLmNvbSIsIm5hbWUiOiJBZGEgXC8gTG92ZWxhY2UgXHUwMGU5IiwiZXhwIjo0MTAyNDQ0ODAwLCJhdWQiOiJteWEifQ==.be4d6bf1fa76c2f694be894dd9bdbe81dd6a8569f6066fc41b58fbc28795fe5e';
const MOBILE = 'eyJ1c2VySWQiOjcsImVtYWlsIjoiTWVtYmVyQE15YXZhbmEuY29tIiwibmFtZSI6Ik0iLCJleHAiOjQxMDI0NDQ4MDB9.3ddcb2b010dcfb3617c6445d0c640edc090aa8eec11cfaae7ff5dd2d83ab905f';
const EXPIRED = 'eyJ1c2VySWQiOjQyLCJlbWFpbCI6ImFAYi5jb20iLCJleHAiOjEwMDB9.edeee40dbe8d0d07ca0ba3131b486645c844243d9383359512d0304c556256f4';
const GUEST = 'eyJ1c2VySWQiOiJndWVzdF8zZjFjMmE5ZS0xMTExLTQyMjItODMzMy05NDQ0NTU1NTY2NjYiLCJlbWFpbCI6IiIsIm5hbWUiOiJHdWVzdCIsImlzR3Vlc3QiOnRydWUsImV4cCI6NDEwMjQ0NDgwMCwiYXVkIjoibXlhIn0=.c84bf99f309262134f17d4f2ff5b4a94e1c9ad52dba33c172d8ffd8e105ef6b9';

const reqWith = ({ headers = {}, body = {} } = {}) => ({ headers, body });

describe('memberIdentity', () => {
    let mod;
    const env = { ...process.env };
    beforeEach(() => {
        jest.resetModules();
        process.env.MYA_MEMBER_TOKEN_SECRET = 'old-secret, test-secret';
        delete process.env.MYA_AUTH_MODE;
        delete process.env.MYA_AUTH_ENFORCE_HISTORY;
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        mod = require('../auth/memberIdentity');
    });
    afterEach(() => {
        process.env = { ...env };
        jest.restoreAllMocks();
    });

    test('verifies a PHP-minted token, including escaped slashes and unicode', () => {
        const r = mod.verifyMemberToken(WEB);
        expect(r.ok).toBe(true);
        expect(r.payload.userId).toBe(42);
        expect(r.payload.name).toBe('Ada / Lovelace é');
    });

    test('rejects tampered, expired, unsigned and wrong-secret tokens', () => {
        const [b64, sig] = WEB.split('.');
        const forged = Buffer.from(Buffer.from(b64, 'base64').toString().replace('42', '1')).toString('base64');
        expect(mod.verifyMemberToken(forged + '.' + sig).reason).toBe('bad_signature');
        expect(mod.verifyMemberToken(EXPIRED).reason).toBe('expired');
        expect(mod.verifyMemberToken('nodot').reason).toBe('malformed');
        expect(mod.verifyMemberToken(WEB, { secrets: ['other'] }).reason).toBe('bad_signature');
        expect(mod.verifyMemberToken(WEB, { secrets: [] }).reason).toBe('no_secret_configured');
    });

    test('a valid token overrides a spoofed user ID (observe mode)', () => {
        const id = mod.resolveIdentity(reqWith({ headers: { 'x-mya-token': WEB } }), '1');
        expect(id).toMatchObject({ userId: '42', verified: true, reason: 'token_overrode_claim' });
    });

    test('web widget token in experienceContext matches the WordPress ID', () => {
        const id = mod.resolveIdentity(reqWith({ body: { experienceContext: { chatToken: WEB } } }), 42);
        expect(id).toMatchObject({ userId: '42', verified: true, reason: 'token' });
    });

    test('mobile token keeps the email ID the app stores conversations under', () => {
        const req = reqWith({ headers: { authorization: 'Bearer ' + MOBILE } });
        expect(mod.resolveIdentity(req, 'Member@Myavana.com')).toMatchObject({ userId: 'Member@Myavana.com', verified: true });
        expect(mod.resolveIdentity(req, 'victim@example.com')).toMatchObject({ userId: 'member@myavana.com', reason: 'token_overrode_claim' });
    });

    test('observe mode keeps old clients working without a token', () => {
        expect(mod.resolveIdentity(reqWith(), 'someone@example.com')).toMatchObject({ userId: 'someone@example.com', verified: false });
        expect(mod.resolveDataOwner(reqWith(), '17', 'conversations')).toBe('17');
    });

    test('enforce mode turns unverified requests into an isolated guest', () => {
        process.env.MYA_AUTH_MODE = 'enforce';
        const id = mod.resolveIdentity(reqWith(), '17');
        expect(id.verified).toBe(false);
        expect(id.userId).toMatch(/^guest_unverified_[0-9a-f]{20}$/);
        expect(mod.resolveDataOwner(reqWith(), '17', 'conversations')).toBeNull();
        expect(mod.resolveDataOwner(reqWith({ headers: { 'x-mya-token': WEB } }), '42', 'conversations')).toBe('42');
    });

    test('a random guest ID can still read its own guest history when enforced', () => {
        process.env.MYA_AUTH_ENFORCE_HISTORY = 'true';
        const guestId = 'guest_3f1c2a9e-1111-4222-8333-944455556666';
        expect(mod.resolveDataOwner(reqWith(), guestId, 'conversations')).toBe(guestId);
        expect(mod.resolveIdentity(reqWith({ headers: { 'x-mya-token': GUEST } }), guestId)).toMatchObject({ userId: guestId, verified: true, isGuest: true });
    });

    test('MYA_AUTH_MODE=off restores the legacy behaviour', () => {
        process.env.MYA_AUTH_MODE = 'off';
        expect(mod.resolveIdentity(reqWith({ headers: { 'x-mya-token': WEB } }), '1').userId).toBe('1');
    });

    test('stats count unverified traffic by route and platform', () => {
        mod.resolveIdentity(reqWith({ headers: { 'x-platform': 'ios' } }), 'a@b.com', { route: 'chat/stream' });
        expect(mod.getAuthStats().unverified['chat/stream|ios|missing']).toBe(1);
    });
});
