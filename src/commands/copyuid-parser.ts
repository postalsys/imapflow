import { countRange, expandRange, getStatusCode, parseBigIntValue, setElements } from '../tools.js';
import { MAX_UID_MAP_ENTRIES } from '../handler/limits.js';
import type { ImapAttribute, ImapAttributeList, ImapResponse } from '../handler/types.js';
import type { CopyResponseObject } from '../types.js';

/**
 * Whether a value is a complete uid-set (RFC 4315): comma separated UIDs and UID ranges. The UID
 * map pairs the source and destination sets by position, so a set with a malformed element must
 * be refused as a whole: skipping the element, as expandRange() does, would shift every UID after
 * it onto the wrong counterpart. Checked per element, as a whole-set regex with an unbounded
 * repeat can overflow the regex engine on very long sets.
 */
const UID_SET_ELEMENT = /^\d+(:\d+)?$/;
const isUidSet = (value: unknown): value is string => {
    if (typeof value !== 'string') {
        return false;
    }
    for (const part of setElements(value)) {
        if (!UID_SET_ELEMENT.test(part)) {
            return false;
        }
    }
    return true;
};

// The UIDs of a uid-set attribute, or false when the attribute is not a complete uid-set or names
// more UIDs than a uidMap may hold. Counted before expanding: a partial map would be misleading
const uidSetValues = (attribute: ImapAttribute | undefined): number[] | false => {
    const value = attribute && attribute.value;
    return isUidSet(value) && countRange(value) <= MAX_UID_MAP_ENTRIES ? expandRange(value) : false;
};

/**
 * The response code section of a COPYUID response.
 *
 * @param response - IMAP response object with attributes
 * @returns The section, undefined when the response carries no COPYUID code
 */
export const copyUidSection = (response: ImapResponse): ImapAttributeList | undefined =>
    getStatusCode(response) === 'COPYUID' ? response.attributes?.[0]?.section : undefined;

/**
 * Parses COPYUID response code from an IMAP response (RFC 4315).
 * Used by both COPY and MOVE commands to extract the UID mapping
 * from source mailbox to destination mailbox.
 *
 * @param response - IMAP response object with attributes
 * @param map - Result map to populate with uidValidity and uidMap
 */
export function parseCopyUid(response: ImapResponse, map: CopyResponseObject): void {
    let codeSection = copyUidSection(response);
    if (!codeSection) {
        return;
    }

    // Only a bounded pure digit string is accepted: isNaN() also passes values like "1e5" or
    // "Infinity", which BigInt() then rejects with a throw that loses the uidMap.
    let uidValidity = parseBigIntValue(codeSection[1] && codeSection[1].value);
    if (uidValidity !== false) {
        map.uidValidity = uidValidity;
    }

    const sourceUids = uidSetValues(codeSection[2]);
    const destinationUids = uidSetValues(codeSection[3]);
    if (sourceUids && destinationUids && sourceUids.length === destinationUids.length) {
        const uidMap = new Map<number, number>();
        for (let i = 0; i < sourceUids.length; i++) {
            uidMap.set(sourceUids[i], destinationUids[i]);
        }
        map.uidMap = uidMap;
    }
}
