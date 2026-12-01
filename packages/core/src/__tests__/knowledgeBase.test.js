jest.mock('../database', () => ({ pgClient: { query: jest.fn() } }));

const {
    extractTerms,
    rankFaqCandidates,
    splitIntoChunks,
    searchKnowledge,
    formatKnowledgeBlock,
    getConfigVersion,
    resetConfigVersionMemo,
} = require('../knowledgeBase');

describe('knowledgeBase', () => {
    test('extractTerms keeps content words only and is safe for to_tsquery', () => {
        expect(extractTerms("Hi Mya! How do I cancel my subscription?? ' OR 1=1 --")).toEqual(['cancel', 'subscription']);
        expect(extractTerms('hi')).toEqual([]);
    });

    test('rankFaqCandidates drops loose matches and duplicates', () => {
        const terms = ['ship', 'internationally'];
        const rows = [
            { faq_id: 1, question: 'Why is my hair shedding so much?', answer: 'Shedding happens when…' },
            { faq_id: 2, question: 'Do you ship internationally?', answer: 'Yes, to 30 countries.' },
            { faq_id: 3, question: 'do you ship internationally', answer: 'Duplicate entry.' },
        ];
        const ranked = rankFaqCandidates(rows, terms, 5);
        expect(ranked.map((r) => r.faq_id)).toEqual([2]);
    });

    test('splitIntoChunks keeps every part of a long document', () => {
        const doc = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} about porosity and moisture.`).join('\n\n');
        const chunks = splitIntoChunks(doc);
        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.join('\n\n')).toContain('Paragraph 39');
        chunks.forEach((c) => expect(c.length).toBeLessThanOrEqual(900));
    });

    test('searchKnowledge returns matching FAQs and the relevant document passage', async () => {
        const client = {
            query: jest.fn(async (sql) => {
                if (sql.includes('FROM faqs')) {
                    return { rows: [{ faq_id: 7, question: 'How do I cancel my app subscription?', answer: 'Settings > Subscription > Cancel.' }] };
                }
                return {
                    rows: [{
                        id: 3,
                        title: 'Membership policy',
                        extracted_text: 'Intro about the company.\n\nTo cancel a subscription, open Settings and choose Cancel. Refunds are not prorated.',
                    }],
                };
            }),
        };
        const result = await searchKnowledge('how can I cancel my subscription', { client });
        expect(result.faqs[0].faq_id).toBe(7);
        expect(result.passages[0].text).toContain('Refunds are not prorated');
        const block = formatKnowledgeBlock(result);
        expect(block).toContain('MYAVANA KNOWLEDGE BASE');
        expect(block).toContain('Settings > Subscription > Cancel.');
        expect(block).toContain('From "Membership policy"');
    });

    test('searchKnowledge survives a missing training_data table', async () => {
        const client = {
            query: jest.fn(async (sql) => {
                if (sql.includes('training_data')) {
                    const err = new Error('relation "training_data" does not exist');
                    err.code = '42P01';
                    throw err;
                }
                return { rows: [] };
            }),
        };
        await expect(searchKnowledge('wash day routine', { client })).resolves.toEqual(
            expect.objectContaining({ faqs: [], passages: [] })
        );
    });

    test('formatKnowledgeBlock is empty when nothing matched', () => {
        expect(formatKnowledgeBlock({ faqs: [], passages: [] })).toBe('');
    });

    test('getConfigVersion reads the shared counter and returns null when the table is missing', async () => {
        resetConfigVersionMemo();
        const ok = { query: jest.fn(async () => ({ rows: [{ version: '42' }] })) };
        expect(await getConfigVersion(ok)).toBe('42');

        resetConfigVersionMemo();
        const missing = { query: jest.fn(async () => { const e = new Error('missing'); e.code = '42P01'; throw e; }) };
        expect(await getConfigVersion(missing)).toBeNull();
    });
});
