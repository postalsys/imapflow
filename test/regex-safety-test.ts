import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Most regular expressions in src/ run on strings that come from the server or from a
// message sender. A pattern that backtracks on a crafted string (exponential, or polynomial
// like /\(.*\)/g on a long run of "(") blocks the event loop, so every regular expression
// literal in src/ is checked with recheck, a static ReDoS analyzer. A RegExp built at runtime
// can not be checked this way and is not allowed.

// the pure backend analyzes in this process: no worker thread, no native binary or JVM
process.env.RECHECK_SYNC_BACKEND = 'pure';
const { checkSync } = await import('recheck');

const srcDir = fileURLToPath(new URL('../src/', import.meta.url));

interface FoundRegex {
    location: string;
    source: string;
    flags: string;
}

const collectRegexes = (): { literals: FoundRegex[]; dynamic: string[] } => {
    let literals: FoundRegex[] = [];
    let dynamic: string[] = [];
    let files = fs.readdirSync(srcDir, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts') && !file.endsWith('.d.ts'));
    for (let file of files) {
        let sourceFile = ts.createSourceFile(file, fs.readFileSync(path.join(srcDir, file), 'utf8'), ts.ScriptTarget.Latest, true);
        let locate = (node: ts.Node) => `src/${file}:${sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
        let visit = (node: ts.Node) => {
            if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
                let text = node.getText();
                let end = text.lastIndexOf('/');
                literals.push({ location: locate(node), source: text.slice(1, end), flags: text.slice(end + 1) });
            } else if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText() === 'RegExp') {
                dynamic.push(`${locate(node)} ${node.getText()}`);
            }
            ts.forEachChild(node, visit);
        };
        visit(sourceFile);
    }
    return { literals, dynamic };
};

describe('regex-safety', () => {
    let { literals, dynamic } = collectRegexes();

    it('finds the regular expressions in src/', () => {
        // guards against the scan silently finding nothing after a layout change
        assert.ok(literals.length > 50, `only ${literals.length} found`);
    });

    it('no regular expression literal in src/ is open to ReDoS', () => {
        let unsafe = literals
            .map(regex => ({ ...regex, result: checkSync(regex.source, regex.flags) }))
            .filter(({ result }) => result.status !== 'safe')
            .map(({ location, source, flags, result }) => {
                let detail = result.status === 'vulnerable' ? `${result.complexity.type}, attack ${JSON.stringify(result.attack.pattern)}` : result.status;
                return `${location} /${source}/${flags}: ${detail}`;
            });
        assert.deepEqual(unsafe, []);
    });

    it('src/ builds no RegExp at runtime', () => {
        assert.deepEqual(dynamic, []);
    });

    it('flags the pattern of the Content-Transfer-Encoding ReDoS', () => {
        // the check catches a polynomial blowup, not only an exponential one
        let result = checkSync('\\(.*\\)', 'g');
        assert.equal(result.status, 'vulnerable');
        assert.equal(result.status === 'vulnerable' && result.complexity.type, 'polynomial');
    });
});
