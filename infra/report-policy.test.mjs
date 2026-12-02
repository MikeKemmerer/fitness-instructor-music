import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { requiredHostedBrowserTests, requiredHostedCaseNames, requiredHostedTests, requiredLocalTests } from './report-policy.mjs';

function fixture() {
  return { success: true, numFailedTests: 0, numPassedTests: 15, numPendingTests: 4, testResults: [
    { name: '/workspace/tests/hosted-browser.test.ts', assertionResults: requiredHostedCaseNames.map(title => ({ title, status: 'passed' })) },
    { name: '/workspace/tests/loudness.test.ts', assertionResults: ['02', '06', '11', '12'].map(index => ({
      title: `compares authorized private file index ${index} through the actual stored AAC pipeline`, status: 'pending' })) },
  ] };
}

test('accepts only the four explicit opt-in private comparisons', () => {
  assert.equal(requiredHostedTests(fixture()).passed, 15);
});

test('accepts additional passing hosted cases without capping coverage at the historical count', () => {
  const report = fixture();
  report.testResults[0].assertionResults.push({ title: 'unified routine saves the complete v2 sequence', status: 'passed' });
  report.numPassedTests++;
  assert.equal(requiredHostedTests(report).hostedBrowser, 16);
  report.testResults[0].assertionResults.at(-1).status = 'pending';
  assert.throws(() => requiredHostedTests(report));
});

test('local results allow only hosted declarations plus their sentinel and the four private opt-ins', () => {
  const report = fixture();
  report.testResults[0].assertionResults.push({ title: 'additional v2 case', status: 'pending' },
    { title: 'Requires frontend/dist built with VITE_HOSTED_PILOT=true', status: 'pending' });
  report.testResults[0].assertionResults.forEach(test => { test.status = 'pending'; });
  report.testResults.push({ name: '/workspace/tests/security.test.ts', assertionResults: [{ title: 'security', status: 'passed' }] });
  report.numPassedTests = 1;
  report.numPendingTests = 21;
  assert.equal(requiredLocalTests(report).hostedCasesDeferred, 16);
  for (const mutate of [
    value => { value.testResults[0].assertionResults.pop(); value.numPendingTests--; },
    value => { value.testResults[2].assertionResults[0].status = 'pending'; value.numPendingTests++; value.numPassedTests--; },
    value => { value.testResults[0].assertionResults[0].status = 'passed'; },
  ]) {
    const invalid = structuredClone(report);
    mutate(invalid);
    assert.throws(() => requiredLocalTests(invalid));
  }
});

test('rejects unrelated skips, failures, missing results and duplicate optional cases', () => {
  for (const mutate of [
    report => { report.testResults[0].assertionResults[0].status = 'pending'; },
    report => { report.testResults[0].assertionResults[0].status = 'failed'; },
    report => { report.testResults[0].assertionResults.pop(); report.numPassedTests--; },
    report => { report.testResults[0].assertionResults[0].title = 'Requires frontend/dist built with VITE_HOSTED_PILOT=true'; },
    report => { report.testResults[0].assertionResults[0].title = 'unrelated replacement case'; },
    report => { report.testResults[0].assertionResults[0].title = report.testResults[0].assertionResults[1].title; },
    report => { report.testResults[1].name = '/workspace/tests/other.test.ts'; },
    report => { report.numFailedTests = 1; },
    report => { report.success = false; },
    report => { report.testResults[1].assertionResults[0].title = 'another test'; },
    report => { report.testResults[1].assertionResults[0].title = report.testResults[1].assertionResults[1].title; },
    report => { report.numPassedTests++; },
    report => { report.numPendingTests++; },
  ]) {
    const report = fixture();
    mutate(report);
    assert.throws(() => requiredHostedTests(report));
  }
});

test('hosted browser-only results require every hosted case to pass and nothing else', () => {
  const browserOnly = () => ({ success: true, numFailedTests: 0, numPassedTests: 15, numPendingTests: 0,
    testResults: [fixture().testResults[0]] });
  assert.deepEqual(requiredHostedBrowserTests(browserOnly()), { passed: 15, hostedBrowser: 15 });
  for (const mutate of [
    report => { report.testResults.push(fixture().testResults[1]); },
    report => { report.testResults[0].name = '/workspace/tests/other.test.ts'; },
    report => { report.testResults[0].assertionResults[0].status = 'pending'; report.numPassedTests--; report.numPendingTests++; },
    report => { report.testResults[0].assertionResults[0].status = 'failed'; },
    report => { report.testResults[0].assertionResults.pop(); report.numPassedTests--; },
    report => { report.testResults[0].assertionResults[0].title = 'Requires frontend/dist built with VITE_HOSTED_PILOT=true'; },
    report => { report.numPassedTests++; },
    report => { report.success = false; },
  ]) {
    const report = browserOnly();
    mutate(report);
    assert.throws(() => requiredHostedBrowserTests(report));
  }
});

// Every other case here builds fixtures from the manifest, so only reading the real spec catches a rename.
test('required coverage names still exist in the hosted browser spec', () => {
  const source = readFileSync(new URL('../tests/hosted-browser.test.ts', import.meta.url), 'utf8');
  for (const name of requiredHostedCaseNames) {
    const declared = name.replace(/ \(\d+ channels, \d+ comment bytes\)$/, ' (%i channels, %i comment bytes)');
    assert(source.includes(`'${declared}'`), `Renamed or removed required hosted case: ${name}`);
  }
});