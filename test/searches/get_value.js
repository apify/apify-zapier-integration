/* eslint-env mocha */
const zapier = require('zapier-platform-core');
const chai = require('chai');
const chaiAsPromised = require('chai-as-promised');
const nock = require('nock');

const { TEST_USER_TOKEN, apifyClient, randomString, randomApifyId, getMockKVStore } = require('../helpers');
const App = require('../../index');

const { expect } = chai;
chai.use(chaiAsPromised);

const appTester = zapier.createAppTester(App);

describe('get key-value store value', () => {
    let testStoreId = randomApifyId();

    before(async () => {
        if (TEST_USER_TOKEN) {
            // Create key-value store for testing
            const store = await apifyClient.keyValueStores().getOrCreate(`test-zapier-${randomString()}`);
            testStoreId = store.id;
        }
    });

    after(async () => {
        if (TEST_USER_TOKEN) {
            await apifyClient.keyValueStore(testStoreId).delete();
        }
    });

    afterEach(async () => {
        if (!TEST_USER_TOKEN) {
            nock.cleanAll();
        }
    });

    it('work for JSON with object structure', async () => {
        const storeKey = randomString();
        const storeValue = { key: 'value' };

        if (TEST_USER_TOKEN) {
            // Create record
            await apifyClient.keyValueStore(testStoreId).setRecord({
                key: storeKey,
                contentType: 'application/json',
                value: storeValue,
            });
        }

        const bundle = {
            authData: {
                access_token: TEST_USER_TOKEN,
            },
            inputData: {
                storeIdOrName: testStoreId,
                key: storeKey,
            },
        };

        let scope;
        if (!TEST_USER_TOKEN) {
            scope = nock('https://api.apify.com');
            scope.get(`/v2/key-value-stores/${testStoreId}`)
                .reply(200, { data: getMockKVStore({ id: testStoreId }) });
            scope.head(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
                .reply(200, undefined, {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(JSON.stringify(storeValue)),
                });
            scope.get(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
                .reply(200, storeValue);
        }

        const testResult = await appTester(App.searches.keyValueStoreGetValue.operation.perform, bundle);

        expect(storeValue).to.be.eql(testResult[0]);
        scope?.done();
    }).timeout(10000);

    it('work for JSON without object structure', async () => {
        const storeKey = randomString();
        const storeValue = 'Just some text.';

        if (TEST_USER_TOKEN) {
            // Create record
            await apifyClient.keyValueStore(testStoreId)
                .setRecord({
                    key: storeKey,
                    contentType: 'application/json',
                    value: storeValue,
                });
        }

        const bundle = {
            authData: {
                access_token: TEST_USER_TOKEN,
            },
            inputData: {
                storeIdOrName: testStoreId,
                key: storeKey,
            },
        };

        let scope;
        if (!TEST_USER_TOKEN) {
            scope = nock('https://api.apify.com');
            scope.get(`/v2/key-value-stores/${testStoreId}`)
                .reply(200, { data: getMockKVStore({ id: testStoreId }) });
            scope.head(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
                .reply(200, undefined, {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(JSON.stringify(storeValue)),
                });
            scope.get(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
                .reply(200, `"${storeValue}"`, {
                    'content-type': 'application/json',
                });
        }

        const testResult = await appTester(App.searches.keyValueStoreGetValue.operation.perform, bundle);

        expect(storeValue).to.be.eql(testResult[0].value);

        scope?.done();
    }).timeout(10000);

    it('throws a descriptive error when the record is missing', async () => {
        const storeKey = randomString();

        const bundle = {
            authData: {
                access_token: TEST_USER_TOKEN,
            },
            inputData: {
                storeIdOrName: testStoreId,
                key: storeKey,
            },
        };

        let scope;
        if (!TEST_USER_TOKEN) {
            scope = nock('https://api.apify.com');
            scope.get(`/v2/key-value-stores/${testStoreId}`)
                .reply(200, { data: getMockKVStore({ id: testStoreId }) });
            scope.head(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
                .reply(404);
        }

        await expect(appTester(App.searches.keyValueStoreGetValue.operation.perform, bundle))
            .to.be.rejectedWith(/No record found for key/);
        scope?.done();
    }).timeout(10000);

    it('throws when an ID-shaped store is not found instead of creating one', async () => {
        if (TEST_USER_TOKEN) return; // Only run with nock mocks

        const missingStoreId = 'aBcDeFgHiJkLmNoPq'; // 17-char, ID-shaped
        const bundle = {
            authData: { access_token: TEST_USER_TOKEN },
            inputData: { storeIdOrName: missingStoreId, key: randomString() },
        };

        // No POST is mocked, so scope.done() proves no store was created.
        const scope = nock('https://api.apify.com');
        scope.get(`/v2/key-value-stores/${missingStoreId}`)
            .reply(404, { error: { type: 'record-not-found', message: 'Key-value store was not found' } });

        await expect(appTester(App.searches.keyValueStoreGetValue.operation.perform, bundle))
            .to.be.rejectedWith(/does not exist/);
        scope.done();
    });

    it('throws when a store name is not found instead of creating it', async () => {
        if (TEST_USER_TOKEN) return; // Only run with nock mocks

        const storeName = 'my-zapier-store';
        const bundle = {
            authData: { access_token: TEST_USER_TOKEN },
            inputData: { storeIdOrName: storeName, key: randomString() },
        };

        const scope = nock('https://api.apify.com');
        scope.get(`/v2/key-value-stores/~${storeName}`)
            .reply(404, { error: { type: 'record-not-found', message: 'Key-value store was not found' } });

        await expect(appTester(App.searches.keyValueStoreGetValue.operation.perform, bundle))
            .to.be.rejectedWith(/does not exist/);
        scope.done();
    });

    it('resolves a bare store name in the token owner\'s account', async () => {
        if (TEST_USER_TOKEN) return; // Only run with nock mocks

        const storeName = 'my-zapier-store';
        const storeKey = randomString();
        const storeValue = { key: 'value' };
        const bundle = {
            authData: { access_token: TEST_USER_TOKEN },
            inputData: { storeIdOrName: storeName, key: storeKey },
        };

        const scope = nock('https://api.apify.com');
        scope.get(`/v2/key-value-stores/~${storeName}`)
            .reply(200, { data: getMockKVStore({ id: testStoreId, name: storeName }) });
        scope.head(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
            .reply(200, undefined, {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(JSON.stringify(storeValue)),
            });
        scope.get(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
            .reply(200, storeValue);

        const testResult = await appTester(App.searches.keyValueStoreGetValue.operation.perform, bundle);

        expect(storeValue).to.be.eql(testResult[0]);
        scope.done();
    });

    it('work for plain text', async () => {
        const storeKey = randomString();
        const storeValue = 'Just some text.';

        if (TEST_USER_TOKEN) {
            // Create record
            await apifyClient.keyValueStore(testStoreId)
                .setRecord({
                    key: storeKey,
                    contentType: 'text/plain',
                    value: storeValue,
                });
        }

        const bundle = {
            authData: {
                access_token: TEST_USER_TOKEN,
            },
            inputData: {
                storeIdOrName: testStoreId,
                key: storeKey,
            },
        };

        let scope;
        if (!TEST_USER_TOKEN) {
            scope = nock('https://api.apify.com');
            scope.get(`/v2/key-value-stores/${testStoreId}`)
                .reply(200, { data: getMockKVStore({ id: testStoreId }) });
            scope.head(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
                .reply(200, undefined, {
                    'content-type': 'text/plain',
                    'content-length': Buffer.byteLength(JSON.stringify(storeValue)),
                });
            scope.get(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
                .reply(200, `"${storeValue}"`, {
                    'content-type': 'text/plain',
                });
        }

        const testResult = await appTester(App.searches.keyValueStoreGetValue.operation.perform, bundle);

        expect(storeValue).to.be.eql(testResult[0].value);

        scope?.done();
    }).timeout(10000);

    it('work for pdf', async () => {
        const storeKey = randomString();

        if (TEST_USER_TOKEN) {
            // The action reads only the record's content type and size, never its body, so a placeholder is enough.
            await apifyClient.keyValueStore(testStoreId)
                .setRecord({
                    key: storeKey,
                    contentType: 'application/pdf',
                    value: Buffer.from('%PDF-1.4\n%%EOF\n'),
                });
        }

        const bundle = {
            authData: {
                access_token: TEST_USER_TOKEN,
            },
            inputData: {
                storeIdOrName: testStoreId,
                key: storeKey,
            },
        };

        let scope;
        if (!TEST_USER_TOKEN) {
            scope = nock('https://api.apify.com');
            scope.get(`/v2/key-value-stores/${testStoreId}`)
                .reply(200, { data: getMockKVStore({ id: testStoreId }) });
            scope.head(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
                .reply(200, undefined, {
                    'content-type': 'application/pdf',
                    'content-length': 196420, // Example size
                });
        }

        const testResult = await appTester(App.searches.keyValueStoreGetValue.operation.perform, bundle);

        expect(testResult)
            .to
            .be
            .eql([{
                contentType: 'application/pdf',
                value: 'hydrate|||{'
                    + '"type":"file",'
                    + '"method":"hydrators.stashFunction",'
                    + '"bundle":{'
                    + `"storeId":"${testStoreId}",`
                    + `"key":"${storeKey}",`
                    + '"contentType":"application/pdf"'
                    + '}'
                    + '}|||hydrate',
            }]);

        scope?.done();
    }).timeout(10000);

    // Mocked only: a live run would need a real record over 120MB, uploaded on every run. The size check reads
    // only the content-length header, which the mock sets.
    it('throw for file bigger than 120MB (mocked)', async function () {
        if (TEST_USER_TOKEN) this.skip();

        const storeKey = randomString();

        const bundle = {
            authData: {
                access_token: TEST_USER_TOKEN,
            },
            inputData: {
                storeIdOrName: testStoreId,
                key: storeKey,
            },
        };

        const scope = nock('https://api.apify.com');
        scope.get(`/v2/key-value-stores/${testStoreId}`)
            .reply(200, { data: getMockKVStore({ id: testStoreId }) });
        scope.head(`/v2/key-value-stores/${testStoreId}/records/${storeKey}`)
            .reply(200, undefined, {
                'content-type': 'application/zip',
                'content-length': 222282476, // 200MB
            });

        await expect(appTester(App.searches.keyValueStoreGetValue.operation.perform, bundle))
            .to
            .be
            .rejectedWith(/File size exceeds Zapier operating constraints/);

        scope.done();
    });

    ['.', '..', 'a/b', 'a\\b', 'a?b', 'a%2Fb'].forEach((key) => {
        it(`rejects the invalid record key ${JSON.stringify(key)} without any request`, async () => {
            if (TEST_USER_TOKEN) return; // Only run with nock mocks

            const bundle = {
                authData: { access_token: TEST_USER_TOKEN },
                inputData: { storeIdOrName: testStoreId, key },
            };

            // No mocks and no network: any request, including the store lookup, fails with a different error.
            nock.disableNetConnect();
            try {
                await expect(appTester(App.searches.keyValueStoreGetValue.operation.perform, bundle))
                    .to.be.rejectedWith(/Record key .* isn't valid/);
            } finally {
                nock.enableNetConnect();
            }
        });
    });
});
