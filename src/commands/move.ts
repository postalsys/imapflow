import { normalizePath, encodePath, hasCapability, reportCommandError, getSelectedMailbox } from '../tools.js';
import { copyUidSection, parseCopyUid } from './copyuid-parser.js';
import type { ImapFlow, ExecResponse } from '../imap-flow.js';
import type { ImapAttributeNode, ImapResponse } from '../handler/types.js';
import type { CopyResponseObject, MessageRangeOptions } from '../types.js';

/**
 * Moves messages from the current mailbox to another mailbox.
 *
 * @param connection - IMAP connection instance
 * @param range - Message sequence number or UID range
 * @param destination - Destination mailbox path
 * @param options - Move options
 * @param options.uid - If true, use UID MOVE instead of MOVE
 * @returns Move result with UID mapping if available, false on failure, or undefined if preconditions not met
 */
export default async function move(
    connection: ImapFlow,
    range: string,
    destination: string | string[],
    options?: MessageRangeOptions | undefined
): Promise<CopyResponseObject | false | undefined> {
    let mailbox = getSelectedMailbox(connection);
    if (!mailbox || !range || !destination) {
        // nothing to do here
        return;
    }

    options = options || {};
    destination = normalizePath(connection, destination);

    let attributes: ImapAttributeNode[] = [
        { type: 'SEQUENCE', value: range },
        { type: 'ATOM', value: encodePath(connection, destination) }
    ];

    let map: CopyResponseObject = { path: mailbox.path, destination };

    // Fallback for servers without the MOVE extension (RFC 6851):
    // emulate MOVE using COPY + flag as \Deleted + EXPUNGE.
    if (!hasCapability(connection, 'MOVE')) {
        let result = await connection.messageCopy(range, destination, options);
        if (!result) {
            // The source must stay untouched when the copy failed, otherwise the messages are lost
            return result;
        }
        let deleted = await connection.messageDelete(range, Object.assign({ silent: true }, options));
        // Messages that were copied but not removed from the source mean the move did not complete
        return deleted ? result : false;
    }

    let response: ExecResponse;
    let untaggedCopyUid: ImapResponse | undefined;
    try {
        // Some servers send COPYUID in an untagged OK before the tagged response,
        // others include it in the tagged OK. We check both to be safe.
        response = await connection.exec(options.uid ? 'UID MOVE' : 'MOVE', attributes, {
            untagged: {
                OK: async (untagged: ImapResponse) => {
                    // Only the last one counts, so it is read once the command completed: a
                    // server could send any number of them, each naming a million messages
                    if (copyUidSection(untagged)) {
                        untaggedCopyUid = untagged;
                    }
                }
            }
        });
        response.next();

        if (untaggedCopyUid) {
            parseCopyUid(untaggedCopyUid, map);
        }
        parseCopyUid(response.response, map);
        return map;
    } catch (err: any) {
        await reportCommandError(connection, err);
        return false;
    }
}
