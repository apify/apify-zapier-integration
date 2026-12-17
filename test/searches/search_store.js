/* eslint-env mocha */
const _ = require('lodash');
const zapier = require('zapier-platform-core');
const chai = require('chai');
const chaiAsPromised = require('chai-as-promised');
const nock = require('nock');
const { TEST_USER_TOKEN } = require('../helpers');
const { STORE_ACTOR_SAMPLE, STORE_ACTOR_OUTPUT_FIELDS } = require('../../src/consts');

const App = require('../../index');

chai.use(chaiAsPromised);
const { expect } = chai;

const appTester = zapier.createAppTester(App);

const searchStore = (inputData) => appTester(App.searches.searchApifyStore.operation.perform, {
    authData: { access_token: TEST_USER_TOKEN },
    inputData,
});

// nock matches the query exactly, so any param beyond `query` leaves the request unmatched.
const mockEmptyStoreSearch = (query) => nock('https://api.apify.com')
    .get('/v2/store')
    .query(query)
    .reply(200, { data: { total: 0, count: 0, offset: 0, limit: query.limit, items: [] } });

// A realistic pair of store items, including nested `stats` and extra fields that curation must drop.
const STORE_ITEMS = [
    {
        id: 'LpVuK3Zozwuipa5bp',
        name: 'linkedin-profile-scraper',
        title: 'LinkedIn Profile Scraper',
        description: 'Extract detailed information from LinkedIn profiles in bulk.',
        username: 'harvestapi',
        url: 'https://apify.com/harvestapi/linkedin-profile-scraper',
        categories: ['GENERATE_LEADS', 'SOCIAL_MEDIA', 'LINKEDIN'],
        stats: {
            totalUsers: 48054,
            totalRuns: 16075561,
            // Non-curated stats that must not leak through.
            totalUsers7Days: 1210,
            totalUsers30Days: 4388,
            totalUsers90Days: 11021,
            actorReviewRating: 4.6,
            actorReviewCount: 87,
        },
        // Non-curated fields that must not leak through.
        pictureUrl: 'https://example.com/pic.webp',
        currentPricingInfo: { pricingModel: 'PAY_PER_EVENT' },
    },
    {
        id: 'dev0FusionActorId',
        name: 'Linkedin-Profile-Scraper',
        title: 'Mass Linkedin Profile Scraper',
        description: 'Scrape LinkedIn profiles at scale.',
        username: 'dev_fusion',
        url: 'https://apify.com/dev_fusion/Linkedin-Profile-Scraper',
        categories: ['GENERATE_LEADS', 'PROFILES'],
        stats: {
            totalUsers: 61620,
            totalRuns: 22069898,
            totalUsers7Days: 950,
            totalUsers30Days: 3702,
            totalUsers90Days: 9874,
            actorReviewRating: 4.2,
            actorReviewCount: 53,
        },
    },
];

describe('search apify store', () => {
    afterEach(async () => {
        if (!TEST_USER_TOKEN) {
            nock.cleanAll();
        }
    });

    it('returns a curated array of actors when results are found', async () => {
        const bundle = {
            authData: {
                access_token: TEST_USER_TOKEN,
            },
            inputData: {
                query: 'linkedin scraper',
                limit: 2,
            },
        };

        let scope;
        if (!TEST_USER_TOKEN) {
            scope = nock('https://api.apify.com')
                .get('/v2/store')
                .query({ search: 'linkedin scraper', limit: 2 })
                .reply(200, {
                    data: {
                        total: 4624,
                        count: 2,
                        offset: 0,
                        limit: 2,
                        items: STORE_ITEMS,
                    },
                });
        }

        const testResult = await appTester(App.searches.searchApifyStore.operation.perform, bundle);

        expect(testResult).to.be.an('array');
        expect(testResult.length).to.be.at.least(1);

        const [actor] = testResult;
        expect(actor.id).to.be.a('string');
        expect(actor.name).to.be.a('string');
        expect(actor.username).to.be.a('string');
        // The API finds an Actor by ID or `username~name` only, never by a bare name.
        expect(actor.actorSlug).to.be.eql(`${actor.username}~${actor.name}`);
        // `stats` stays nested, so Zapier resolves the `stats__*` output fields and shows their labels.
        expect(actor.stats.totalRuns).to.be.a('number');
        expect(actor.stats__totalRuns).to.be.eql(undefined);
        // Non-curated fields must not leak through.
        expect(actor.pictureUrl).to.be.eql(undefined);
        expect(actor.currentPricingInfo).to.be.eql(undefined);
        // The live Store API doesn't return `lastRunStartedAt` for every Actor (or at all), so it's optional here.
        expect(actor.stats).to.include.all.keys('totalRuns', 'totalUsers');
        expect(['totalRuns', 'totalUsers', 'lastRunStartedAt']).to.include.members(Object.keys(actor.stats));

        if (!TEST_USER_TOKEN) {
            expect(testResult.length).to.be.eql(2);
            expect(actor.actorSlug).to.be.eql('harvestapi~linkedin-profile-scraper');
            expect(actor.stats).to.be.eql({ totalRuns: 16075561, totalUsers: 48054 });
            // The sample and output fields must describe what the search actually returns.
            expect(Object.keys(actor)).to.be.eql(Object.keys(STORE_ACTOR_SAMPLE));
            expect(Object.keys(STORE_ACTOR_SAMPLE.stats)).to.have.members(Object.keys(actor.stats));
            STORE_ACTOR_OUTPUT_FIELDS.forEach(({ key }) => expect(_.has(actor, key.split('__')), key).to.be.eql(true));
        }

        scope?.done();
    });

    it('does not send a saved Offset', async () => {
        // The Offset field stays for existing Zaps, but its value is ignored.
        const scope = TEST_USER_TOKEN ? null : mockEmptyStoreSearch({ search: 'google maps', limit: 5 });

        const testResult = await searchStore({ query: 'google maps', limit: 5, offset: 10 });

        expect(testResult).to.be.an('array');
        scope?.done();
    });

    // Against the live API, 100 Store results can take longer than mocha's default 2 s.
    it('caps Limit at 100', async () => {
        const scope = TEST_USER_TOKEN ? null : mockEmptyStoreSearch({ search: 'scraper', limit: 100 });

        const testResult = await searchStore({ query: 'scraper', limit: 500 });

        expect(testResult).to.be.an('array');
        expect(testResult.length).to.be.at.most(100);
        scope?.done();
    }).timeout(30_000);

    it('uses 10 when Limit is empty', async () => {
        const scope = TEST_USER_TOKEN ? null : mockEmptyStoreSearch({ search: 'scraper', limit: 10 });

        const testResult = await searchStore({ query: 'scraper', limit: '' });

        expect(testResult).to.be.an('array');
        expect(testResult.length).to.be.at.most(10);
        scope?.done();
    });

    it('shows the API error for a Limit below 1', async () => {
        let scope;
        if (!TEST_USER_TOKEN) {
            scope = nock('https://api.apify.com')
                .get('/v2/store')
                .query({ search: 'scraper', limit: -5 })
                .reply(400, { error: { type: 'invalid-request', message: 'Pagination limit must be greater than zero' } });
        }

        await expect(searchStore({ query: 'scraper', limit: -5 })).to.be.rejectedWith(/greater than zero/);
        scope?.done();
    });

    it('keeps the Offset field, as removing it is a breaking change for Zapier', () => {
        const offsetField = App.searches.searchApifyStore.operation.inputFields.find(({ key }) => key === 'offset');

        expect(offsetField).to.include({ key: 'offset', required: false, type: 'integer' });
    });

    it('returns an empty array when no actors match', async () => {
        const bundle = {
            authData: {
                access_token: TEST_USER_TOKEN,
            },
            inputData: {
                query: 'zzzznomatchqwerty12345',
                limit: 5,
            },
        };

        let scope;
        if (!TEST_USER_TOKEN) {
            scope = nock('https://api.apify.com')
                .get('/v2/store')
                .query({ search: 'zzzznomatchqwerty12345', limit: 5 })
                .reply(200, {
                    data: {
                        total: 0,
                        count: 0,
                        offset: 0,
                        limit: 5,
                        items: [],
                    },
                });
        }

        const testResult = await appTester(App.searches.searchApifyStore.operation.perform, bundle);

        expect(testResult).to.be.an('array');
        expect(testResult.length).to.be.eql(0);

        scope?.done();
    });
});
