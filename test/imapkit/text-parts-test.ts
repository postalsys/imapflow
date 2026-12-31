import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readContent, startImapKit } from '../fixtures/imapkit.js';

// downloadMany() with decodeText reads the text parts of a message in one FETCH, where download()
// needs a command or more for each. Both have to give the same text, so every kind of part goes
// through both, against a real session.

const latin1 = (text: string) => Buffer.from(text, 'latin1');

// name, MIME headers, content as sent, the text, or false for a part that is not to be decoded
const PARTS: Array<[string, string[], Buffer, Buffer | false]> = [
    ['utf-8 as is', ['Content-Type: text/plain; charset=utf-8'], Buffer.from('h\u00f5'), Buffer.from('h\u00f5')],
    ['no charset', ['Content-Type: text/plain'], Buffer.from('plain'), Buffer.from('plain')],
    [
        'iso-8859-1 in quoted-printable',
        ['Content-Type: text/html; charset=iso-8859-1', 'Content-Transfer-Encoding: quoted-printable'],
        Buffer.from('<p>caf=E9 =3D soft=\r\nbreak</p>'),
        Buffer.from('<p>caf\u00e9 = softbreak</p>')
    ],
    [
        'raw 8-bit bytes in quoted-printable',
        ['Content-Type: text/plain; charset=iso-8859-1', 'Content-Transfer-Encoding: quoted-printable'],
        latin1('caf\u00e9 =E4'),
        Buffer.from('caf\u00e9 \u00e4')
    ],
    [
        'windows-1251 in base64',
        ['Content-Type: text/plain; charset=windows-1251', 'Content-Transfer-Encoding: base64'],
        Buffer.from(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]).toString('base64')),
        Buffer.from('\u041f\u0440\u0438\u0432\u0435\u0442')
    ],
    ['iso-2022-jp', ['Content-Type: text/plain; charset=iso-2022-jp'], Buffer.from('\x1b$B$3$s$K$A$O\x1b(B'), Buffer.from('\u3053\u3093\u306b\u3061\u306f')],
    [
        'format=flowed with delsp and a charset',
        ['Content-Type: text/plain; charset=iso-8859-1; format=flowed; delsp=yes'],
        latin1('one \r\ntw\u00f6\r\nthree'),
        Buffer.from('onetw\u00f6\nthree')
    ],
    ['an unknown charset stays as it is', ['Content-Type: text/plain; charset=x-made-up'], latin1('caf\u00e9'), latin1('caf\u00e9')],
    [
        'a text file stays as it is',
        ['Content-Type: text/plain; charset=iso-8859-1', 'Content-Disposition: attachment; filename=a.txt'],
        latin1('caf\u00e9'),
        false
    ],
    ['other types stay as they are', ['Content-Type: text/csv; charset=iso-8859-1'], latin1('caf\u00e9'), false]
];

const CRLF = Buffer.from('\r\n');
const MESSAGE = Buffer.concat([
    Buffer.from('From: a@example.com\r\nSubject: parts\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n'),
    ...PARTS.flatMap(([, headers, content]) => [Buffer.from(`--b\r\n${headers.join('\r\n')}\r\n\r\n`), content, CRLF]),
    Buffer.from('--b--\r\n')
]);
const NUMBERS = PARTS.map((_, i) => String(i + 1));

const openMessage = async (t: any) => {
    const kit = await startImapKit(t, { server: { plugins: ['UIDPLUS'], storage: { INBOX: { messages: [{ raw: MESSAGE }] } } } });
    const client = await kit.connect();
    await client.mailboxOpen('INBOX');
    return { kit, client };
};

describe('imapkit: text parts', () => {
    it('downloadMany with decodeText gives the text download() gives', async t => {
        const { kit, client } = await openMessage(t);
        const many = await client.downloadMany('1', NUMBERS, { uid: true, decodeText: true });
        const lastPart = `BODY\\.PEEK\\[${PARTS.length}\\]`;
        assert.ok(kit.sent(new RegExp(`UID FETCH 1 .*BODY\\.PEEK\\[1\\.MIME\\].*${lastPart}`, 'i')), 'every part is asked in one command');

        for (const [i, [name, , sent, text]] of PARTS.entries()) {
            const part = String(i + 1);
            assert.equal(many[part].content.toString('hex'), (text || sent).toString('hex'), name);
            const single = await client.download('1', part, { uid: true });
            assert.equal(many[part].content.toString('hex'), (await readContent(single.content)).toString('hex'), `${name}, compared with download()`);
            assert.equal(many[part].meta.charset, single.meta.charset, `${name}, charset`);
        }
        await client.logout();
    });

    it('downloadMany without it only removes the transfer encoding', async t => {
        const { client } = await openMessage(t);
        const many = await client.downloadMany('1', NUMBERS, { uid: true });
        for (const [i, [name]] of PARTS.entries()) {
            const part = String(i + 1);
            const single = await client.download('1', part, { uid: true, decodeText: false });
            assert.equal(many[part].content.toString('hex'), (await readContent(single.content)).toString('hex'), name);
            assert.equal(many[part].meta.charset, single.meta.charset, `${name}, charset`);
        }
        await client.logout();
    });
});
