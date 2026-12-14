const _ = require('lodash');
const {
    STORE_ACTOR_SAMPLE,
    STORE_ACTOR_OUTPUT_FIELDS,
    APIFY_API_ENDPOINTS,
} = require('../consts');
const { wrapRequestWithRetries } = require('../request_helpers');

const DEFAULT_STORE_SEARCH_LIMIT = 10;
// The API returns at most 100 Actors for a keyword search.
const MAX_STORE_SEARCH_LIMIT = 100;

// Deep property paths passed to `_.pick`. `stats` stays nested and trimmed to the popularity
// signals, because Zapier resolves `stats__*` output field keys as a path into `stats`, a literal
// `stats__totalRuns` key would not get its label.
const CURATED_STORE_ACTOR_FIELDS = [
    'id',
    'name',
    'title',
    'description',
    'username',
    'url',
    'categories',
    'stats.totalRuns',
    'stats.totalUsers',
];

/**
 * Curates a single Apify Store item down to the fields an agent needs to select
 * an Actor and chain it into Run Actor. `actorSlug` is added because the API finds an Actor
 * by ID or `username~name` only, so the bare `name` can't be passed to Run Actor.
 */
// `actorSlug` goes first, because the Zap editor lists result fields in the order of the data.
const curateStoreActor = (item) => ({
    actorSlug: `${item.username}~${item.name}`,
    ..._.pick(item, CURATED_STORE_ACTOR_FIELDS),
});

const searchApifyStore = async (z, bundle) => {
    const { query } = bundle.inputData;
    const limit = Math.min(bundle.inputData.limit || DEFAULT_STORE_SEARCH_LIMIT, MAX_STORE_SEARCH_LIMIT);

    // A keyword search returns one page: the API ignores `offset`, so it isn't sent.
    const response = await wrapRequestWithRetries(z.request, {
        url: APIFY_API_ENDPOINTS.store,
        params: { search: query, limit },
    });

    // After the `parseDataApiObject` middleware the store payload is `{ total, count, ..., items }`.
    const items = response.data.items || [];
    return items.map(curateStoreActor);
};

module.exports = {
    key: 'searchApifyStore',
    noun: 'Store Actor',
    display: {
        label: 'Search Apify Store',
        description: 'Searches Apify Store for Actors that match a keyword or use case, e.g. "linkedin scraper" or "google maps". '
            + 'Returns up to 100 matching Actors. To run one, map its Actor ID or Actor slug to the Actor field of Run Actor. '
            + 'Results come as one page, so refine the query to find other Actors.',
    },

    operation: {
        inputFields: [
            {
                label: 'Search query',
                key: 'query',
                required: true,
                type: 'string',
                helpText: 'Keyword or use-case description to search Apify Store for, e.g. `linkedin scraper`.',
            },
            {
                label: 'Limit',
                key: 'limit',
                required: false,
                type: 'integer',
                // Zapier field defaults must be strings, even for integer fields.
                default: String(DEFAULT_STORE_SEARCH_LIMIT),
                // Zapier fields can't enforce a maximum, so `searchApifyStore` caps the value instead.
                helpText: 'How many Actors to return, from 1 to 100. Defaults to 10, and a larger number counts as 100. '
                    + 'A Zap uses only the first one unless **If multiple search results are found?** is set to return all. '
                    + 'AI agents get all of them.',
            },
            // Removing an input field is a breaking change for Zapier (C002), so Offset stays. A keyword search returns
            // one page and the API ignores `offset`, so `searchApifyStore` doesn't send it.
            {
                label: 'Offset',
                key: 'offset',
                required: false,
                type: 'integer',
                helpText: 'Deprecated and ignored. A search returns only the first page of results, so refine the **Search query** '
                    + 'to find other Actors.',
            },
        ],

        perform: searchApifyStore,

        sample: STORE_ACTOR_SAMPLE,
        outputFields: STORE_ACTOR_OUTPUT_FIELDS,
    },
};
