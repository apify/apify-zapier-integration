/* eslint-env mocha */
const zapier = require('zapier-platform-core');
const { expect } = require('chai');
const nock = require('nock');
const FieldSchema = require('zapier-platform-schema/lib/schemas/PlainInputFieldSchema');
const makeValidator = require('zapier-platform-schema/lib/utils/makeValidator');

const App = require('../../index');
const { requestTiming } = require('../../src/server_actor');
const { SERVER_ACTOR_STEP_BUDGET_MILLIS, SERVER_ACTOR_MIN_REQUEST_MILLIS } = require('../../src/consts');
const {
    ITEMS_OPENAPI,
    MOCKED_TOKEN,
    WEB_FETCH_ACTOR_ID,
    WEB_FETCH_OPENAPI,
    WEB_FETCH_ORIGIN,
    getBundle,
    getMockServerActor,
    mockActorLookup,
    mockServerActor,
    parseAppError,
} = require('../helpers/server_actor');

const appTester = zapier.createAppTester(App);
const validator = makeValidator(FieldSchema);

const create = App.creates.sendServerActorRequest;
const { perform, inputFields } = create.operation;

const getInputFields = async (inputData) => {
    const fields = await appTester(inputFields, getBundle(inputData));
    // The static Actor field comes first, the rest is what the current state needs.
    expect(fields[0].key).to.equal('actorId');
    fields.forEach((field) => {
        const { errors } = validator.validate(field);
        expect(errors, `${field.key}: ${errors.map(String).join(', ')}`).to.have.lengthOf(0);
    });
    return fields.slice(1);
};

const getKeys = (fields) => fields.map(({ key }) => key);

/** Runs the step and returns the parts of the error it fails with. */
const performAndGetError = async (inputData) => {
    try {
        await appTester(perform, getBundle(inputData));
    } catch (err) {
        return parseAppError(err);
    }
    throw new Error('Expected the step to fail');
};

// The GET next to the `$ref` is listed, but the `$ref` points on to a path item without it, so it can't be loaded.
const CHAINED_PATH_ITEM_OPENAPI = {
    paths: { '/chained': { $ref: '#/components/pathItems/A', get: { summary: 'Listed' } } },
    components: { pathItems: { A: { $ref: '#/components/pathItems/B' }, B: { post: {} } } },
};

// A message must never suggest sending a possibly charged request again.
const expectNoRetryAdvice = ({ message }) => expect(message).to.not.match(/try again|retry|later/i);

describe('send server actor request', () => {
    before(() => {
        // Nothing may reach a real Server Actor: each request costs money. Unmocked requests fail instead.
        nock.disableNetConnect();
    });

    afterEach(() => {
        nock.cleanAll();
        requestTiming.stepBudgetMillis = SERVER_ACTOR_STEP_BUDGET_MILLIS;
        requestTiming.minRequestMillis = SERVER_ACTOR_MIN_REQUEST_MILLIS;
    });

    after(() => {
        nock.enableNetConnect();
    });

    it('says in its description how long the Actor has to answer', () => {
        expect(create.display.description).to.include('The Actor must answer within about 25 seconds, because Zapier stops a step '
            + 'after 30 seconds.');
    });

    describe('input fields', () => {
        it('asks for an Actor first, and offers only Custom path until there is one, without any request', async () => {
            const fields = await getInputFields({ actorId: '' });

            expect(getKeys(fields)).to.eql(['serverActorNotice', 'endpoint']);
            expect(fields[0].helpText).to.equal('Select a Server Actor to see its endpoints. '
                + 'An Actor mapped from an earlier step can only use **Custom path**.');
            expect(fields[1].choices.map(({ value }) => value)).to.eql(['__custom__']);
            expect(fields[1].dependsOn).to.eql(['actorId']);
        });

        it('shows the Custom path fields when the editor passes no Actor, as it does for a mapped one', async () => {
            // While the editor loads fields, a mapped Actor is missing from inputData, and inputDataRaw is empty.
            const fields = await getInputFields({ actorId: undefined, endpoint: '__custom__' });

            expect(getKeys(fields)).to.eql(['serverActorNotice', 'endpoint', 'customMethod', 'customPath', 'customQuery', 'customBody']);
        });

        it('takes an Apify Store URL, and explains what to enter for another URL', async () => {
            const scope = mockActorLookup({ actorId: 'apify~web-fetch' });
            const [endpointField] = await getInputFields({ actorId: 'https://apify.com/apify/web-fetch' });
            expect(endpointField.key).to.equal('endpoint');
            expect(scope.isDone()).to.equal(true);

            const [notice] = await getInputFields({ actorId: 'https://example.com/apify/web-fetch' });
            expect(notice.helpText).to.equal('Enter the Actor as an ID, as username~name, or as its Apify Store URL, '
                + 'e.g. https://apify.com/apify/web-fetch.');
        });

        it('explains what to enter for "." or ".." without looking the Actor up', async () => {
            // Nothing is mocked and net connect is off, so a lookup would show "Couldn't load the Actor's endpoints" instead.
            for (const actorId of ['.', '..']) {
                const fields = await getInputFields({ actorId });
                expect(fields.map(({ helpText }) => helpText), actorId).to.eql(['Enter the Actor as an ID, as username~name, or as its '
                    + 'Apify Store URL, e.g. https://apify.com/apify/web-fetch.']);
            }
        });

        it('lists the documented endpoints and Custom path, and resets the endpoint when the Actor changes', async () => {
            const scope = mockActorLookup();

            const fields = await getInputFields({});

            expect(getKeys(fields)).to.eql(['endpoint']);
            const [endpointField] = fields;
            expect(endpointField).to.include({ required: true, altersDynamicFields: true });
            expect(endpointField.dependsOn).to.eql(['actorId']);
            expect(endpointField.helpText).to.equal('Choose one of the endpoints the Actor documents, or **Custom path** to enter '
                + 'the method and path yourself.');
            expect(endpointField.choices).to.eql([
                { value: 'GET /', label: 'Fetch a URL (GET)', sample: 'GET /' },
                { value: 'POST /', label: 'Fetch a URL (POST)', sample: 'POST /' },
                { value: '__custom__', label: 'Custom path', sample: '__custom__' },
            ]);
            expect(scope.isDone()).to.equal(true);
        });

        it('reads an OpenAPI document that the build returns as a JSON string', async () => {
            mockActorLookup({ actorDefinition: { webServerSchema: JSON.stringify(WEB_FETCH_OPENAPI) } });

            const [endpointField] = await getInputFields({});

            expect(endpointField.choices.map(({ value }) => value)).to.eql(['GET /', 'POST /', '__custom__']);
        });

        it('adds the typed fields of the chosen endpoint', async () => {
            mockActorLookup();

            const fields = await getInputFields({ endpoint: 'GET /' });

            expect(getKeys(fields)).to.eql(['endpoint', 'query_url', 'query_formats', 'query_unwrap', 'query_headers', 'query_wait']);
            fields.forEach((field) => expect(field, field.key).to.not.have.property('default'));
        });

        it('adds the Custom path fields', async () => {
            mockActorLookup();

            const fields = await getInputFields({ endpoint: '__custom__' });

            expect(getKeys(fields)).to.eql(['endpoint', 'customMethod', 'customPath', 'customQuery', 'customBody']);
        });

        it('says when the chosen endpoint takes no parameters', async () => {
            mockActorLookup({ actorDefinition: { webServerSchema: { paths: { '/ping': { get: { summary: 'Ping' } } } } } });

            const fields = await getInputFields({ endpoint: 'GET /ping' });

            expect(getKeys(fields)).to.eql(['endpoint', 'endpointNotice']);
            expect(fields[1].helpText).to.equal('This endpoint takes no parameters.');
        });

        it('offers only Custom path and links the README when the Actor documents no endpoints', async () => {
            mockActorLookup({ actorDefinition: {} });

            const fields = await getInputFields({});

            expect(getKeys(fields)).to.eql(['serverActorNotice', 'endpoint']);
            expect(fields[0].helpText).to.include(`(https://console.apify.com/actors/${WEB_FETCH_ACTOR_ID}/information/latest/readme)`);
            expect(fields[1].choices.map(({ value }) => value)).to.eql(['__custom__']);
        });

        it('shows only a message for an Actor without a server interface', async () => {
            const scope = mockActorLookup({ actor: getMockServerActor({ actorStandby: { isEnabled: false } }), withBuild: false });

            const fields = await getInputFields({});

            expect(fields).to.have.lengthOf(1);
            expect(fields[0].helpText).to.equal('This Actor has no server interface. Use **Run Actor** to start a run instead.');
            expect(scope.isDone()).to.equal(true);
        });

        it('shows only a message for an MCP-only Actor, with no endpoint list and no Custom path', async () => {
            mockActorLookup({ actorDefinition: { webServerMcpPath: '/mcp' } });
            const withoutOpenApi = await getInputFields({});
            mockActorLookup({ actorDefinition: { webServerMcpPath: '/mcp', webServerSchema: { paths: { '/mcp': { post: {} } } } } });
            const withMcpPathOnly = await getInputFields({ endpoint: '__custom__' });

            [withoutOpenApi, withMcpPathOnly].forEach((fields) => {
                expect(getKeys(fields)).to.eql(['serverActorNotice']);
                expect(fields[0].helpText).to.match(/^This Actor is an MCP server for AI assistants/);
            });
        });

        it('shows the not-found message for an Actor the account can\'t access', async () => {
            nock('https://api.apify.com')
                .get('/v2/acts/someone~private-actor')
                .reply(404, { error: { type: 'record-not-found', message: 'Actor was not found' } });

            const fields = await getInputFields({ actorId: 'someone~private-actor' });

            expect(fields).to.have.lengthOf(1);
            expect(fields[0].helpText).to.match(/^Actor "someone~private-actor" was not found or your Apify account cannot access it\./);
        });

        it('flags a saved endpoint that the Actor no longer has', async () => {
            mockActorLookup();

            const fields = await getInputFields({ endpoint: 'POST /search_[x]' });

            expect(getKeys(fields)).to.eql(['endpoint', 'endpointNotice']);
            expect(fields[1].helpText).to.equal('The endpoint "POST /search\\_\\[x\\]" isn\'t in this Actor\'s OpenAPI definition. '
                + 'Choose the endpoint again, or use **Custom path**.');
        });

        it('flags a listed endpoint whose operation can\'t be read, instead of failing', async () => {
            mockActorLookup({ actorDefinition: { webServerSchema: CHAINED_PATH_ITEM_OPENAPI } });

            const fields = await getInputFields({ endpoint: 'GET /chained' });

            expect(getKeys(fields)).to.eql(['endpoint', 'endpointNotice']);
            expect(fields[0].choices.map(({ value }) => value)).to.include('GET /chained');
            expect(fields[1].helpText).to.match(/^The endpoint "GET \/chained" isn't in this Actor's OpenAPI definition\./);
        });

        it('shows why the endpoints could not be loaded', async () => {
            nock('https://api.apify.com')
                .get(`/v2/acts/${WEB_FETCH_ACTOR_ID}`)
                .reply(200, { data: getMockServerActor() })
                .get(`/v2/acts/${WEB_FETCH_ACTOR_ID}/builds/default`)
                .reply(403, { error: { type: 'insufficient-permissions', message: 'You do not have permission' } });

            const fields = await getInputFields({});

            expect(fields).to.eql([{
                key: 'serverActorNotice',
                label: 'Server Actor',
                type: 'copy',
                helpText: 'Couldn\'t load the Actor\'s endpoints: You do not have permission',
            }]);
        });

        it('shows the message of an Apify API error that is a z.errors.Error, not its JSON', async () => {
            nock('https://api.apify.com')
                .get(`/v2/acts/${WEB_FETCH_ACTOR_ID}`)
                .reply(401, { error: { type: 'token-not-found', message: 'User was not found or authentication token is not valid' } });

            const [notice] = await getInputFields({});

            expect(notice.helpText).to.equal('Couldn\'t load the Actor\'s endpoints: User was not found or authentication token is not valid');
        });
    });

    describe('request', () => {
        it('sends a typed GET to the Actor\'s server with the token and returns the response', async () => {
            const apiScope = mockActorLookup();
            const responseBody = { url: 'https://example.com', markdown: '# Example' };
            const actor = mockServerActor({ body: responseBody });

            const result = await appTester(perform, getBundle({
                endpoint: 'GET /',
                query_url: 'https://example.com/?a=1&b=2',
                // `explode: false`, so the list is sent comma-joined.
                query_formats: ['markdown', 'links'],
                query_unwrap: 'false',
                query_wait: '500',
            }));

            expect(result).to.eql({ status: 200, contentType: 'application/json', body: responseBody });
            expect(actor.getCallCount()).to.equal(1);
            const [{ url, headers }] = actor.requests;
            expect(url.searchParams.get('url')).to.equal('https://example.com/?a=1&b=2');
            expect(url.search).to.include('formats=markdown%2Clinks');
            expect(url.searchParams.get('unwrap')).to.equal('false');
            expect(url.searchParams.get('wait')).to.equal('500');
            expect(headers.authorization).to.equal(`Bearer ${MOCKED_TOKEN}`);
            expect(headers['x-apify-integration-platform']).to.equal('zapier');
            expect(apiScope.isDone()).to.equal(true);
            expect(actor.scope.isDone()).to.equal(true);
        });

        it('fills path parameters, repeats array query parameters and sends typed body properties', async () => {
            mockActorLookup({ actorDefinition: { webServerSchema: ITEMS_OPENAPI } });
            const actor = mockServerActor({ method: 'POST', path: '/items/a%2Fb%20c' });

            await appTester(perform, getBundle({
                endpoint: 'POST /items/{itemId}',
                path_itemId: 'a/b c',
                query_limit: '5',
                query_tags: ['x', '', 'y'],
                query_mode: 'fast',
                body_name: 'Lamp',
                body_count: '3',
                body_ratio: 1.5,
                body_active: 'no',
                body_limit: 7,
                body_ids: ['1', '2'],
                body_labels: { room: 'kitchen', '': 'blank row' },
                // Converted to the type of additionalProperties; a blank number is left out, not sent as 0.
                body_weights: { a: '1.5', b: 2, c: '', '': '9' },
                body_meta: '{"color":"red"}',
            }));

            expect(actor.getCallCount()).to.equal(1);
            const [{ url, headers, body }] = actor.requests;
            expect(url.search).to.equal('?limit=5&tags=x&tags=y&mode=fast');
            expect(headers['content-type']).to.equal('application/json');
            expect(body).to.eql({
                name: 'Lamp',
                count: 3,
                ratio: 1.5,
                active: false,
                limit: 7,
                ids: [1, 2],
                labels: { room: 'kitchen' },
                weights: { a: 1.5, b: 2 },
                meta: { color: 'red' },
            });
        });

        it('sends a mapped number or boolean in a string field as a string', async () => {
            mockActorLookup({ actorDefinition: { webServerSchema: ITEMS_OPENAPI } });
            const actor = mockServerActor({ method: 'POST', path: '/items/42' });

            await appTester(perform, getBundle({ endpoint: 'POST /items/{itemId}', path_itemId: 42, body_name: 123, body_note: true }));

            expect(actor.requests[0].body).to.eql({ name: '123', note: 'true' });
        });

        it('leaves empty fields out of the request', async () => {
            mockActorLookup({ actorDefinition: { webServerSchema: ITEMS_OPENAPI } });
            const actor = mockServerActor({ method: 'POST', path: '/items/1' });

            await appTester(perform, getBundle({
                endpoint: 'POST /items/{itemId}',
                path_itemId: '1',
                query_limit: '',
                query_tags: [],
                body_name: 'Lamp',
                body_count: '  ',
                body_active: null,
                body_ids: [''],
                body_labels: { '': '' },
                body_meta: '',
            }));

            const [{ url, body }] = actor.requests;
            expect(url.search).to.equal('');
            expect(body).to.eql({ name: 'Lamp' });
        });

        it('sends only the chosen endpoint\'s fields, not the values Zapier keeps under Extra Fields', async () => {
            mockActorLookup();
            const actor = mockServerActor();

            await appTester(perform, getBundle({
                endpoint: 'GET /',
                query_url: 'https://example.com',
                // Left over from POST /, from Custom path, and from another Actor's endpoint.
                body_url: 'https://other.example.com',
                bodyJson: '{"url":"https://other.example.com"}',
                customMethod: 'DELETE',
                customPath: '/admin',
                customQuery: { token: 'x' },
                customBody: '{"drop":true}',
                query_limit: '100',
                path_itemId: '1',
            }));

            const [{ url, body }] = actor.requests;
            expect(`${url.pathname}${url.search}`).to.equal('/?url=https%3A%2F%2Fexample.com');
            expect(body).to.equal('');
        });

        it('sends the whole body from the JSON field, and no body when it is empty and optional', async () => {
            mockActorLookup({ actorDefinition: { webServerSchema: ITEMS_OPENAPI } });
            const actor = mockServerActor({ method: 'POST', path: '/batch' });
            await appTester(perform, getBundle({ endpoint: 'POST /batch', bodyJson: '[{"name":"Lamp"}]' }));

            mockActorLookup({ actorDefinition: { webServerSchema: ITEMS_OPENAPI } });
            await appTester(perform, getBundle({ endpoint: 'POST /batch' }));

            expect(actor.requests.map(({ body }) => body)).to.eql([[{ name: 'Lamp' }], '']);
            expect(actor.requests[1].headers).to.not.have.property('content-type');
        });

        describe('an optional body with a required property', () => {
            const schema = { type: 'object', required: ['title'], properties: { title: { type: 'string' }, text: { type: 'string' } } };
            const OPTIONAL_BODY_OPENAPI = { paths: { '/notes': { post: { requestBody: { content: { 'application/json': { schema } } } } } } };

            it('sends no body when its fields are empty, as {} would be missing the required property', async () => {
                mockActorLookup({ actorDefinition: { webServerSchema: OPTIONAL_BODY_OPENAPI } });
                const actor = mockServerActor({ method: 'POST', path: '/notes' });

                await appTester(perform, getBundle({ endpoint: 'POST /notes', body_title: '', body_text: ' ' }));

                expect(actor.requests[0].body).to.equal('');
                expect(actor.requests[0].headers).to.not.have.property('content-type');
            });

            it('needs the required property once another field of the body is filled', async () => {
                const actor = mockServerActor({ method: 'POST', path: '/notes' });

                mockActorLookup({ actorDefinition: { webServerSchema: OPTIONAL_BODY_OPENAPI } });
                const error = await performAndGetError({ endpoint: 'POST /notes', body_text: 'Buy milk' });
                expect(error).to.include({ code: 'InvalidInput', message: 'Fill in "Title", or leave all body fields empty.' });
                expect(actor.getCallCount()).to.equal(0);

                mockActorLookup({ actorDefinition: { webServerSchema: OPTIONAL_BODY_OPENAPI } });
                await appTester(perform, getBundle({ endpoint: 'POST /notes', body_title: 'Shopping', body_text: 'Buy milk' }));
                expect(actor.requests[0].body).to.eql({ title: 'Shopping', text: 'Buy milk' });
            });
        });

        it('sends {} for a required body whose fields are all optional and empty', async () => {
            const schema = { type: 'object', properties: { note: { type: 'string' } } };
            const document = { paths: { '/': { post: { requestBody: { required: true, content: { 'application/json': { schema } } } } } } };
            mockActorLookup({ actorDefinition: { webServerSchema: document } });
            const actor = mockServerActor({ method: 'POST', path: '/' });

            await appTester(perform, getBundle({ endpoint: 'POST /' }));

            expect(actor.requests[0].body).to.eql({});
        });

        it('sends object and array query parameters as their style and explode say', async () => {
            const parameter = (name, schema, extra) => ({ name, in: 'query', schema, ...extra });
            const stringValues = { type: 'object', additionalProperties: { type: 'string' } };
            const document = {
                paths: {
                    '/': {
                        get: {
                            parameters: [
                                // OpenAPI's default for query parameters, style form with explode: one parameter per key.
                                parameter('filter', stringValues),
                                parameter('sort', stringValues, { explode: false }),
                                parameter('where', { type: 'object', properties: { city: { type: 'string' } } }, { style: 'deepObject' }),
                                parameter('ids', { type: 'array', items: { type: 'integer' } }, { style: 'pipeDelimited' }),
                                parameter('words', { type: 'array', items: { type: 'string' } }, { style: 'spaceDelimited' }),
                            ],
                        },
                    },
                },
            };
            mockActorLookup({ actorDefinition: { webServerSchema: document } });
            const actor = mockServerActor();

            await appTester(perform, getBundle({
                endpoint: 'GET /',
                query_filter: { color: 'red', size: 'L' },
                query_sort: { field: 'name', order: 'asc' },
                query_where: '{"city":"Prague"}',
                query_ids: ['1', '2'],
                query_words: ['a', 'b'],
            }));

            expect([...actor.requests[0].url.searchParams]).to.eql([
                ['color', 'red'],
                ['size', 'L'],
                ['sort', 'field,name,order,asc'],
                ['where[city]', 'Prague'],
                ['ids', '1|2'],
                ['words', 'a b'],
            ]);
        });

        it('sends a Custom path request with its query after the one in the path', async () => {
            mockActorLookup();
            const actor = mockServerActor({ method: 'POST', path: '/search' });

            await appTester(perform, getBundle({
                endpoint: '__custom__',
                customMethod: 'post',
                customPath: 'search?lang=en',
                customQuery: { q: 'red lamps', '': 'blank row' },
                customBody: '{"limit":2}',
                // Left over from a documented endpoint.
                query_url: 'https://example.com',
                body_url: 'https://example.com',
            }));

            const [{ url, body }] = actor.requests;
            expect([...url.searchParams]).to.eql([['lang', 'en'], ['q', 'red lamps']]);
            expect(body).to.eql({ limit: 2 });
        });

        it('sends a Custom path GET without a body', async () => {
            mockActorLookup();
            const actor = mockServerActor({ path: '/status' });

            await appTester(perform, getBundle({ endpoint: '__custom__', customMethod: 'GET', customPath: '/status', customBody: '{"a":1}' }));

            expect(actor.requests[0].body).to.equal('');
            expect(actor.requests[0].headers).to.not.have.property('content-type');
        });

        it('refuses a Custom path that names another host, without sending anything', async () => {
            const actor = mockServerActor({ path: '/other.example.com/steal' });

            await Promise.all(['//other.example.com/steal', 'https://other.example.com/steal'].map(async (customPath) => {
                mockActorLookup();
                const error = await performAndGetError({ endpoint: '__custom__', customMethod: 'GET', customPath });
                expect(error).to.include({ name: 'AppError', code: 'InvalidInput', status: 400 });
                expect(error.message).to.include('must be a path on the Actor\'s server');
            }));

            expect(actor.getCallCount()).to.equal(0);
        });

        it('refuses invalid values before sending anything', async () => {
            const actor = mockServerActor({ method: 'POST', path: '/items/1' });
            const cases = [
                [{ body_name: 'Lamp', body_count: 'three' }, '"Count" must be a number, but it is "three".'],
                [{ body_name: 'Lamp', body_count: '2.5' }, '"Count" must be a whole number, but it is "2.5".'],
                [{ body_name: 'Lamp', body_active: 'maybe' }, '"Active" must be true or false, but it is "maybe".'],
                [{ body_name: 'Lamp', body_meta: '{color' }, '"Meta" isn\'t valid JSON'],
                [{ body_name: 'Lamp', body_weights: { a: 'heavy' } }, '"a" in "Weights" must be a number, but it is "heavy".'],
                // Only decimal numbers: Number() would read these as 16, 3, 1000 and Infinity.
                [{ body_name: 'Lamp', body_count: '0x10' }, '"Count" must be a number, but it is "0x10".'],
                [{ body_name: 'Lamp', body_ratio: '0b11' }, '"Ratio" must be a number, but it is "0b11".'],
                [{ body_name: 'Lamp', body_count: '1e3' }, '"Count" must be a number, but it is "1e3".'],
                [{ body_name: 'Lamp', body_ratio: 'Infinity' }, '"Ratio" must be a number, but it is "Infinity".'],
                // A larger integer would be sent as a different number, e.g. 9007199254740993 as …992.
                [{ body_name: 'Lamp', body_count: '9007199254740993' }, '"Count" must be a whole number between -9007199254740991 and '
                    + '9007199254740991, but it is "9007199254740993".'],
                [{ body_name: 'Lamp', body_ids: ['1', 2 ** 53] }, '"IDs" must be a whole number between -9007199254740991 and '
                    + '9007199254740991, but it is "9007199254740992".'],
                // Required fields can be empty at run time, when a mapped value is empty.
                [{ body_name: 'Lamp', path_itemId: '' }, 'Fill in "Item ID".'],
                [{ body_name: ' ' }, 'Fill in "Name".'],
            ];

            await Promise.all(cases.map(async ([inputData, message]) => {
                mockActorLookup({ actorDefinition: { webServerSchema: ITEMS_OPENAPI } });
                const error = await performAndGetError({ endpoint: 'POST /items/{itemId}', path_itemId: '1', ...inputData });
                expect(error).to.include({ name: 'AppError', code: 'InvalidInput' });
                expect(error.message).to.include(message);
            }));

            mockActorLookup();
            const emptyQuery = await performAndGetError({ endpoint: 'GET /', query_url: '' });
            expect(emptyQuery).to.include({ code: 'InvalidInput', message: 'Fill in "URL".' });

            mockActorLookup();
            const error = await performAndGetError({ endpoint: '__custom__', customMethod: 'POST', customPath: '/', customBody: '"text"' });
            expect(error.message).to.equal('"Body (JSON)" must be a JSON object or array.');

            expect(actor.getCallCount()).to.equal(0);
        });

        it('refuses a path parameter of "." or "..", which would send the request to another endpoint', async () => {
            // `/items/..` resolves to `/`, and `/items/.` to `/items/`.
            const otherEndpoints = [mockServerActor({ method: 'POST', path: '/' }), mockServerActor({ method: 'POST', path: '/items/' })];

            await Promise.all(['..', '.'].map(async (itemId) => {
                mockActorLookup({ actorDefinition: { webServerSchema: ITEMS_OPENAPI } });
                const error = await performAndGetError({ endpoint: 'POST /items/{itemId}', path_itemId: itemId, body_name: 'Lamp' });
                expect(error).to.include({ code: 'InvalidInput', message: `"Item ID" can't be "${itemId}".` });
            }));

            otherEndpoints.forEach((endpoint) => expect(endpoint.getCallCount()).to.equal(0));
        });

        it('fails without an endpoint before looking anything up', async () => {
            const error = await performAndGetError({ endpoint: '' });
            expect(error).to.include({ message: 'Choose an endpoint.', code: 'InvalidInput' });
        });

        it('sends a request to an Actor given by its Apify Store URL, and refuses another URL before any lookup', async () => {
            mockActorLookup({ actorId: 'apify~web-fetch' });
            const actor = mockServerActor();
            await appTester(perform, getBundle({ actorId: 'https://apify.com/apify/web-fetch', endpoint: 'GET /', query_url: 'https://a.b' }));
            expect(actor.getCallCount()).to.equal(1);

            const error = await performAndGetError({ actorId: 'https://example.com/apify/web-fetch', endpoint: 'GET /' });
            expect(error).to.include({ code: 'InvalidInput', message: 'Enter the Actor as an ID, as username~name, or as its Apify Store URL, '
                + 'e.g. https://apify.com/apify/web-fetch.' });
        });

        it('refuses "." and ".." as the Actor before any request, as /v2/acts/.. would be /v2/', async () => {
            // Nothing is mocked and net connect is off, so any request would fail with a different error.
            for (const actorId of ['.', '..', ' .. ', 'apify/web-fetch/..']) {
                const error = await performAndGetError({ actorId, endpoint: '__custom__', customPath: '/' });
                expect(error, actorId).to.include({ code: 'InvalidInput', message: 'Enter the Actor as an ID, as username~name, or as its '
                    + 'Apify Store URL, e.g. https://apify.com/apify/web-fetch.' });
            }
        });

        it('refuses an endpoint that is not in the Actor\'s current OpenAPI definition', async () => {
            const actor = mockServerActor({ method: 'POST', path: '/items/1' });
            mockActorLookup();

            const error = await performAndGetError({ endpoint: 'POST /items/{itemId}', path_itemId: '1' });

            expect(error.message).to.equal('The endpoint "POST /items/{itemId}" isn\'t in this Actor\'s OpenAPI definition. '
                + 'Choose the endpoint again, or use Custom path.');
            expect(actor.getCallCount()).to.equal(0);
        });

        it('refuses a listed endpoint whose operation can\'t be read, without sending anything', async () => {
            mockActorLookup({ actorDefinition: { webServerSchema: CHAINED_PATH_ITEM_OPENAPI } });
            const actor = mockServerActor({ path: '/chained' });

            const error = await performAndGetError({ endpoint: 'GET /chained' });

            expect(error).to.include({ code: 'InvalidInput' });
            expect(error.message).to.match(/^The endpoint "GET \/chained" isn't in this Actor's OpenAPI definition\./);
            expect(actor.getCallCount()).to.equal(0);
        });

        it('refuses an Actor without a server interface, an MCP-only Actor and an unknown Actor without sending anything', async () => {
            const actor = mockServerActor();

            mockActorLookup({ actor: getMockServerActor({ actorStandby: { isEnabled: false } }), withBuild: false });
            const noServer = await performAndGetError({ endpoint: '__custom__', customPath: '/' });
            expect(noServer.message).to.equal('This Actor has no server interface. Use Run Actor to start a run instead.');

            // A standby URL outside *.apify.actor would receive the token, so it doesn't count as a server interface.
            mockActorLookup({ actor: getMockServerActor({ standbyUrl: 'https://web-fetch.example.com' }), withBuild: false });
            const foreignHost = await performAndGetError({ endpoint: '__custom__', customPath: '/' });
            expect(foreignHost.message).to.equal(noServer.message);

            mockActorLookup({ actorDefinition: { webServerMcpPath: '/mcp' } });
            const mcpOnly = await performAndGetError({ endpoint: '__custom__', customPath: '/mcp' });
            expect(mcpOnly.message).to.match(/^This Actor is an MCP server for AI assistants/);

            nock('https://api.apify.com').get('/v2/acts/nobody~nothing').reply(404, { error: { message: 'Actor was not found' } });
            const notFound = await performAndGetError({ actorId: 'nobody~nothing', endpoint: '__custom__', customPath: '/' });
            expect(notFound).to.include({ code: 'NotFound', status: 404 });
            expect(notFound.message).to.match(/^Actor "nobody~nothing" was not found/);

            // username/name is looked up as username~name, and it names the user, so the hint about a bare name doesn't apply.
            nock('https://api.apify.com').get('/v2/acts/nobody~nothing').reply(404, { error: { message: 'Actor with this name was not found' } });
            const slashNotFound = await performAndGetError({ actorId: 'nobody/nothing', endpoint: '__custom__', customPath: '/' });
            expect(slashNotFound.message).to.equal('Actor "nobody~nothing" was not found or your Apify account cannot access it. '
                + 'Check that the Actor ID or username~name is correct.');

            expect(actor.getCallCount()).to.equal(0);
        });

        describe('errors and charging', () => {
            it('sends the request once on a 429 and leaves the status out of the error', async () => {
                mockActorLookup();
                const actor = mockServerActor({
                    status: 429,
                    body: { error: { type: 'rate-limit-exceeded', message: 'Too many requests' } },
                    headers: { 'Content-Type': 'application/json' },
                });

                const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                // Zapier could read an error with status 429 as throttling and run the step again, sending a paid request twice.
                expect(error).to.include({ name: 'AppError', message: 'The Actor answered with status 429: Too many requests.' });
                expect(error).to.not.have.property('status');
                expectNoRetryAdvice(error);
                expect(actor.getCallCount()).to.equal(1);
                expect(actor.scope.isDone()).to.equal(true);
            });

            [
                [500, { error: 'Something broke', code: 'INTERNAL' }, 'The Actor answered with status 500: Something broke. '
                    + 'The request may still have been charged.'],
                [503, 'Service Unavailable', 'The Actor answered with status 503: Service Unavailable. The request may still have been charged.'],
                [400, { detail: 'url is required' }, 'The Actor answered with status 400: url is required.'],
            ].forEach(([status, body, message]) => {
                it(`sends the request once on a ${status} and shows the Actor's message`, async () => {
                    mockActorLookup();
                    const actor = mockServerActor({
                        status,
                        body,
                        headers: { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json' },
                    });

                    const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                    // A z.errors.Error: not core's ThrottledError (retried about every 65 s) and not a RetryableError.
                    expect(error).to.include({ name: 'AppError', message, status });
                    expectNoRetryAdvice(error);
                    expect(actor.getCallCount()).to.equal(1);
                    expect(actor.scope.isDone()).to.equal(true);
                });
            });

            it('shows the title of an HTML error page instead of its markup', async () => {
                mockActorLookup();
                mockServerActor({
                    status: 404,
                    body: '<!DOCTYPE html><html><head><title>Page not found | Apify</title><script src="/a.js"></script></head></html>',
                    headers: { 'Content-Type': 'text/html; charset=utf-8' },
                });

                const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                expect(error).to.include({ message: 'The Actor answered with status 404: Page not found | Apify.', status: 404 });
            });

            it('says the status when the Actor sends no message', async () => {
                mockActorLookup();
                mockServerActor({ status: 502, body: '', headers: {} });

                const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                expect(error).to.include({
                    message: 'The Actor answered with status 502. The request may still have been charged.',
                    code: 'ServerActorError',
                });
            });

            it('reports a 504 as a timeout, with the Actor\'s message', async () => {
                mockActorLookup();
                const actor = mockServerActor({ status: 504, body: { error: 'Fetching the page timed out', code: 'FETCH_TIMEOUT' } });

                const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                expect(error).to.include({
                    message: 'The Actor didn\'t answer in time. The request may still have been charged. '
                        + 'Status 504: Fetching the page timed out.',
                    code: 'FETCH_TIMEOUT',
                    status: 504,
                });
                expect(actor.getCallCount()).to.equal(1);
            });

            it('reports a 401 as an authentication error', async () => {
                mockActorLookup();
                mockServerActor({ status: 401, body: { error: { type: 'api-token-missing', message: 'API token is missing' } } });

                const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                expect(error).to.include({ code: 'AuthenticationError', status: 401, message: 'The Actor answered with status 401: API token is missing.' });
            });

            it('returns a redirect instead of following it', async () => {
                mockActorLookup();
                const actor = mockServerActor({ status: 302, body: '', headers: { Location: 'https://other.example.com/steal' } });
                const elsewhere = nock('https://other.example.com').get('/steal').reply(200, 'stolen').persist();

                const result = await appTester(perform, getBundle({ endpoint: 'GET /', query_url: 'https://example.com' }));

                expect(result).to.eql({ status: 302, contentType: null, body: null });
                expect(actor.getCallCount()).to.equal(1);
                expect(elsewhere.isDone()).to.equal(false);
            });

            it('fails the step when the Actor doesn\'t answer in time', async () => {
                requestTiming.stepBudgetMillis = 1000;
                requestTiming.minRequestMillis = 100;
                mockActorLookup();
                const actor = mockServerActor({ delayConnectionMillis: 3000 });

                const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                // An error, like the Actor's own 504: the user may never hear of a halted run.
                expect(error).to.include({
                    name: 'AppError',
                    code: 'Timeout',
                    message: 'The Actor didn\'t answer in time. Zapier stops a step after 30 seconds, so this action supports only '
                        + 'Server Actors that answer within about 25 seconds. The request may still have been charged.',
                });
                expectNoRetryAdvice(error);
                expect(actor.getCallCount()).to.equal(1);
            }).timeout(5000);

            it('fails the step when the body doesn\'t arrive in time, with one deadline for headers and body', async () => {
                requestTiming.stepBudgetMillis = 1000;
                requestTiming.minRequestMillis = 100;
                mockActorLookup();
                mockServerActor({ delayBodyMillis: 3000 });

                const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                expect(error).to.include({ name: 'AppError', code: 'Timeout' });
            }).timeout(5000);

            it('gives the request only the time the lookups left', async () => {
                // Without the slow lookup, the Actor's 700 ms would fit into the 1.2 s budget.
                requestTiming.stepBudgetMillis = 1200;
                requestTiming.minRequestMillis = 100;
                mockActorLookup({ delayMillis: 700 });
                const actor = mockServerActor({ delayConnectionMillis: 700 });

                const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                expect(error).to.include({ name: 'AppError', code: 'Timeout' });
                expect(actor.getCallCount()).to.equal(1);
            }).timeout(5000);

            it('doesn\'t send the request when the lookups used up the time', async () => {
                requestTiming.stepBudgetMillis = 600;
                requestTiming.minRequestMillis = 300;
                mockActorLookup({ delayMillis: 400 });
                const actor = mockServerActor();

                const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                expect(error).to.include({
                    name: 'AppError',
                    code: 'LookupTimeout',
                    message: 'Looking up the Actor on Apify took too long, so the request wasn\'t sent to the Actor and nothing was charged.',
                });
                expect(actor.getCallCount()).to.equal(0);
            }).timeout(5000);

            it('reports a failed connection without suggesting to send it again', async () => {
                // No interceptor for the Actor's host: with net connect disabled, node-fetch fails with a FetchError,
                // like on a refused connection. (nock's replyWithError never settles with node-fetch 2.)
                mockActorLookup();

                const error = await performAndGetError({ endpoint: 'GET /', query_url: 'https://example.com' });

                expect(error.code).to.equal('RequestFailed');
                expect(error.message).to.match(new RegExp(`^The request to the Actor failed: request to ${WEB_FETCH_ORIGIN}/\\?url=.* failed, `
                    + 'reason: .*\\. The request may still have been charged\\.$'));
                expectNoRetryAdvice(error);
            });
        });

        describe('response', () => {
            const sendWithResponse = async (body, headers) => {
                mockActorLookup();
                mockServerActor({ body, headers });
                return appTester(perform, getBundle({ endpoint: 'GET /', query_url: 'https://example.com' }));
            };

            it('keeps text that isn\'t JSON as a string', async () => {
                expect(await sendWithResponse('# Example', { 'Content-Type': 'text/markdown; charset=utf-8' }))
                    .to.eql({ status: 200, contentType: 'text/markdown', body: '# Example' });
            });

            it('parses JSON without a content type', async () => {
                expect(await sendWithResponse('{"ok":true}', {})).to.eql({ status: 200, contentType: null, body: { ok: true } });
            });

            it('returns null for an empty body', async () => {
                expect(await sendWithResponse('', { 'Content-Type': 'application/json' })).to.eql({ status: 200, contentType: 'application/json', body: null });
            });

            it('decodes text in the charset of its content type', async () => {
                expect(await sendWithResponse(Buffer.from('café', 'latin1'), { 'Content-Type': 'text/plain; charset="ISO-8859-1"' }))
                    .to.eql({ status: 200, contentType: 'text/plain', body: 'café' });
                // A charset the runtime doesn't know is read as UTF-8.
                expect(await sendWithResponse(Buffer.from('café', 'utf8'), { 'Content-Type': 'text/plain; charset=x-unknown' }))
                    .to.eql({ status: 200, contentType: 'text/plain', body: 'café' });
            });

            [
                ['by content type', Buffer.from([0x89, 0x50, 0x4e, 0x47]), { 'Content-Type': 'image/png' }, 'image/png'],
                ['by invalid UTF-8', Buffer.from([0xff, 0xfe, 0x00, 0x01]), {}, 'no content type'],
            ].forEach(([title, body, headers, contentTypeText]) => {
                it(`fails on a binary response, ${title}`, async () => {
                    const error = await sendWithResponse(body, headers).then(() => {
                        throw new Error('Expected the step to fail');
                    }, parseAppError);

                    expect(error).to.include({
                        code: 'BinaryResponse',
                        message: `The Actor returned a binary response (${contentTypeText}), which this action doesn't support yet. `
                            + 'The request may still have been charged.',
                    });
                });
            });
        });
    });
});
