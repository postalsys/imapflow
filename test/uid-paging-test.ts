import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inWindow, nextWindow, splitUidSet } from '../src/uid-paging.js';

describe('splitUidSet', () => {
    it('keeps a set within the limit as one piece', () => {
        assert.deepEqual(splitUidSet('1:5,7,9', 10), [{ set: '1:5,7,9' }]);
        assert.deepEqual(splitUidSet('*', 10), [{ set: '*' }]);
        assert.deepEqual(splitUidSet('42', 1), [{ set: '42' }]);
    });

    it('pages a range wider than the limit', () => {
        assert.deepEqual(splitUidSet('1:*', 10), [{ set: '1:*', paged: { from: 1, to: '*' } }]);
        assert.deepEqual(splitUidSet('5:100', 10), [{ set: '5:100', paged: { from: 5, to: 100 } }]);
        // written backwards
        assert.deepEqual(splitUidSet('100:5', 10), [{ set: '5:100', paged: { from: 5, to: 100 } }]);
        assert.deepEqual(splitUidSet('*:20', 10), [{ set: '20:*', paged: { from: 20, to: '*' } }]);
    });

    it('counts by span, not by the messages that exist', () => {
        assert.deepEqual(splitUidSet('1:10', 10), [{ set: '1:10' }]);
        assert.deepEqual(splitUidSet('1:11', 10), [{ set: '1:11', paged: { from: 1, to: 11 } }]);
    });

    it('splits a long list into pieces of at most the limit', () => {
        assert.deepEqual(splitUidSet('1,2,3,4,5', 2), [{ set: '1,2' }, { set: '3,4' }, { set: '5' }]);
        assert.deepEqual(splitUidSet('1:3,5:6,8', 4), [{ set: '1:3' }, { set: '5:6,8' }]);
    });

    it('keeps the order around a paged range', () => {
        assert.deepEqual(splitUidSet('1,2,10:*,3', 5), [{ set: '1,2' }, { set: '10:*', paged: { from: 10, to: '*' } }, { set: '3' }]);
    });

    it('hands a set it can not read back whole', () => {
        assert.deepEqual(splitUidSet('1:2:3', 5), [{ set: '1:2:3' }]);
        assert.deepEqual(splitUidSet('$', 5), [{ set: '$' }]);
        assert.deepEqual(splitUidSet('', 5), [{ set: '' }]);
    });
});

describe('nextWindow', () => {
    const window = { from: 10, to: '*' as const };

    it('ends after a page that is not full', () => {
        assert.equal(nextWindow(window, { count: 3, last: 40 }, 5), false);
        assert.equal(nextWindow(window, { count: 0, last: 0 }, 5), false);
        // a full page of rows that all lie outside the window ("n:*" past the last message)
        assert.equal(nextWindow(window, { count: 5, last: 0 }, 5), false);
    });

    it('goes on above a full page of the lowest UIDs', () => {
        assert.deepEqual(nextWindow(window, { count: 5, last: 40 }, 5), { from: 41, to: '*' });
        assert.deepEqual(nextWindow({ from: 10, to: 50 }, { count: 5, last: 40 }, 5), { from: 41, to: 50 });
        assert.equal(nextWindow({ from: 10, to: 40 }, { count: 5, last: 40 }, 5), false);
    });

    it('goes on below the UID a server stopped at', () => {
        assert.deepEqual(nextWindow(window, { count: 5, last: 90, stopped: { limit: 5, uid: 86 } }, 5), { from: 10, to: 85 });
        // also when the page was short: the server decides where it stops
        assert.deepEqual(nextWindow(window, { count: 2, last: 90, stopped: { limit: 5, uid: 86 } }, 5), { from: 10, to: 85 });
        assert.equal(nextWindow(window, { count: 5, last: 14, stopped: { limit: 5, uid: 10 } }, 5), false);
    });

    it('rejects when the server stopped without saying where', () => {
        assert.throws(
            () => nextWindow(window, { count: 5, last: 90, stopped: { limit: 5 } }, 5),
            (err: any) => err.code === 'MessageLimitExceeded'
        );
    });

    it('rejects a stop outside the window, which would widen the walk', () => {
        for (const uid of [5000, 1001, 9]) {
            assert.throws(
                () => nextWindow({ from: 10, to: 1000 }, { count: 5, last: 990, stopped: { limit: 5, uid } }, 5),
                (err: any) => err.code === 'MessageLimitExceeded',
                `uid ${uid}`
            );
        }
    });
});

describe('inWindow', () => {
    it('tells whether a UID lies in a window', () => {
        assert.ok(inWindow(10, { from: 10, to: 20 }));
        assert.ok(inWindow(20, { from: 10, to: 20 }));
        assert.ok(!inWindow(9, { from: 10, to: 20 }));
        assert.ok(!inWindow(21, { from: 10, to: 20 }));
        assert.ok(inWindow(4294967295, { from: 10, to: '*' }));
    });
});
