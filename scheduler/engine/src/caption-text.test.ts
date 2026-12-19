import assert from 'node:assert/strict';
import { test } from 'node:test';
import { metaCommentary, questionCount, repeatsHeadline, splitTrailingHashtags, tidyPunctuation } from './caption-text.ts';

test('two full stops become one, an ellipsis stays', () => {
  assert.equal(tidyPunctuation('A real AI agent..'), 'A real AI agent.');
  assert.equal(tidyPunctuation('Wait... go.. now'), 'Wait... go. now');
});

test('no full stop follows the closing "(link in bio)"', () => {
  assert.equal(tidyPunctuation('Hook.\n\nVisit acme.com (link in bio).'), 'Hook.\n\nVisit acme.com (link in bio)');
  assert.equal(tidyPunctuation('Visit acme.com (link in bio)'), 'Visit acme.com (link in bio)');
});

test('closing hashtag paragraphs are split from the words, and a caption of only tags keeps its text', () => {
  assert.deepEqual(splitTrailingHashtags('Words here.\n\nVisit acme.com\n\n#One #Two'), { body: 'Words here.\n\nVisit acme.com', hashtags: ['#One', '#Two'] });
  assert.deepEqual(splitTrailingHashtags('Words.\n\n#A\n\n#B #C'), { body: 'Words.', hashtags: ['#A', '#B', '#C'] });
  assert.deepEqual(splitTrailingHashtags('No tags at all.'), { body: 'No tags at all.', hashtags: [] });
  assert.deepEqual(splitTrailingHashtags('#OnlyTags'), { body: '#OnlyTags', hashtags: [] });
  assert.deepEqual(splitTrailingHashtags('A #hashtag inside the words stays.'), { body: 'A #hashtag inside the words stays.', hashtags: [] });
});

test('a caption that talks about its own wording, its facts or the post is caught, whichever way it is put', () => {
  const caught = [
    'This post stays with that one design concept and the wording of the stated fact.',
    'It does not add another feature, promise, or detail beyond that statement.',
    'The original wording is kept as the center of this short explanation.',
    'The statement connects a seamless user experience with websites described as custom.',
    'The message is: “Book a 15-minute call.”',
    'Those are left unstated rather than filled in with assumptions.',
    'This post keeps to one verified statement.',
    'The wording is presented as supplied, without adding an interpretation.',
  ];
  for (const sentence of caught) assert.notEqual(metaCommentary(`Your site works on every phone. ${sentence}`), null, sentence);
});

test('ordinary words to a customer are never caught, even ones that use the same nouns', () => {
  const fine = [
    'Your site looks great and works flawlessly on every phone and tablet.',
    'This post is for owners who sell online and are tired of chasing parcels.',
    'The message from our customers is simple: orders should be easy.',
    'We keep the wording clear and the process short.',
    'Our statement of work is one page, so you always know what you are paying for.',
    'Facts first: we reply within a working day.',
  ];
  for (const text of fine) assert.equal(metaCommentary(text), null, text);
});

test('what was caught is returned, so the writer can be told exactly which sentence to remove', () => {
  assert.match(metaCommentary('Good start. This post keeps to one verified statement. End.') ?? '', /This post keeps to one verified statement/);
});

test('"is presented as" and "is described as" talk about the wording too', () => {
  assert.notEqual(metaCommentary('The partnership is presented as a way to stay ahead of the curve.'), null);
  assert.notEqual(metaCommentary('The service is described as fast and simple.'), null);
  assert.equal(metaCommentary('We are known as the team that answers the phone.'), null);
  assert.equal(metaCommentary('Presented as a fixed price, so there are no surprises.'), null);
});

test('questions are counted, and a caption made of a pile of them is easy to see', () => {
  assert.equal(questionCount('What do you want to say first? Which question would you open with? Fine.'), 2);
  assert.equal(questionCount('Is it ready? Yes. Is it fast? Very! Is it cheap? Not really.'), 3);
  assert.equal(questionCount('A caption with no questions. Just plain words.'), 0);
  assert.equal(questionCount('Visit https://acme.test/page?id=3 today.'), 0, 'a question mark inside an address is not a question');
});

test('a caption that only says its headline again is recognised, whatever the capitals or full stops', () => {
  assert.equal(repeatsHeadline('Starts with a Conversation', 'Starts with a |Conversation|'), true);
  assert.equal(repeatsHeadline('starts with a conversation.', 'Starts with a Conversation'), true);
  assert.equal(repeatsHeadline('', 'Starts with a Conversation'), true);
  assert.equal(repeatsHeadline('A conversation is where every project starts, and we listen first.', 'Starts with a Conversation'), false);
});

test('"the message invites readers to..." and similar descriptions of the post are caught, plain invitations are not', () => {
  assert.notEqual(metaCommentary('The message invites readers to partner with the brand to stay ahead.'), null);
  assert.notEqual(metaCommentary('The headline asks whether your site works on a phone.'), null);
  assert.notEqual(metaCommentary('The caption focuses on lead generation.'), null);
  assert.equal(metaCommentary('Our message to every customer is simple: we pick up the phone.'), null);
  assert.equal(metaCommentary('Readers of our newsletter get one tip a week.'), null);
});
