// A server that refuses an APPEND before it reads the literal must never see the message: Yahoo
// answers BAD for a keyword it does not accept and then parses bytes of a non-synchronizing
// literal that are already on the wire as commands, so message content would run in the session.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { listen, makeClient } from './fixtures/scripted-server.js';

const KNOWN = new Set(['CAPABILITY', 'ID', 'LOGIN', 'NAMESPACE', 'ENABLE', 'NOOP', 'LOGOUT', 'APPEND']);
const CAPABILITY = 'IMAP4rev1 LITERAL+ UIDPLUS ID NAMESPACE';

/** Line based like Yahoo: an APPEND is refused at its literal marker, whatever follows is a command line */
const createRefusingServer = () => {
    const lines: string[] = [];
    const server = net.createServer(socket => {
        let buf = '';
        socket.write(`* OK [CAPABILITY ${CAPABILITY}] ready\r\n`);
        socket.on('data', chunk => {
            buf += chunk.toString('binary');
            let idx;
            while ((idx = buf.indexOf('\r\n')) >= 0) {
                const line = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                lines.push(line);
                const [tag = '', command = ''] = line.split(' ');
                const name = command.toUpperCase();
                if (!KNOWN.has(name)) {
                    socket.write(`${tag || '*'} BAD [CLIENTBUG] Command is not a valid IMAP command\r\n`);
                } else if (name === 'APPEND') {
                    socket.write(`${tag} BAD [CLIENTBUG] APPEND Command arguments invalid\r\n`);
                } else if (name === 'CAPABILITY') {
                    socket.write(`* CAPABILITY ${CAPABILITY}\r\n${tag} OK done\r\n`);
                } else if (name === 'LOGOUT') {
                    socket.end(`* BYE bye\r\n${tag} OK done\r\n`);
                } else {
                    socket.write(`${tag} OK done\r\n`);
                }
            }
        });
        socket.on('error', () => {});
    });
    return { server, lines };
};

describe('APPEND refused before the literal', () => {
    it('sends no message bytes and keeps the session usable', async () => {
        const { server, lines } = createRefusingServer();
        const client = makeClient(await listen(server));
        try {
            await client.connect();
            const message = 'From: a@example.com\r\nSubject: test\r\n\r\nzz1 NOOP\r\nzz2 DELETE INBOX\r\n';
            await assert.rejects(client.append('Other', message, ['$Custom']), (err: any) => {
                assert.equal(err.responseStatus, 'BAD');
                assert.equal(err.serverResponseCode, 'CLIENTBUG');
                return true;
            });
            assert.equal(await client.noop(), undefined);

            const appendLine = lines.find(line => / APPEND /.test(line));
            assert.match(appendLine || '', new RegExp(`\\{${Buffer.byteLength(message)}\\}$`));
            // nothing but well-formed commands of the client itself reached the server
            const leaked = lines.filter(line => !KNOWN.has((line.split(' ')[1] || '').toUpperCase()));
            assert.deepEqual(leaked, []);
            assert.ok(!lines.some(line => /^zz\d /.test(line)));
        } finally {
            await client.logout().catch(() => {});
            server.close();
        }
    });
});
