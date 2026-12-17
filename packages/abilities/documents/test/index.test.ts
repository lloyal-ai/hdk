import { describe, it, expect } from 'vitest';
import { attachmentId, MANIFEST_TYPE } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { documentIndexer, unknownDocument } from '../src/documents-index';
import { makeFixture, makeSecond, wordTokenize } from './helpers/fixture';

describe('documentIndexer', () => {
  it('the same attachments give the same index, and a digest is fitted once', async () => {
    const { store, doc, image } = makeFixture();
    let calls = 0;
    const indexFor = documentIndexer(store, async (t) => { calls++; return wordTokenize(t); });
    const a = await indexFor([doc]);
    const b = await indexFor([doc]);
    expect(b).toBe(a);
    expect(a.documents).toHaveLength(1);
    expect(a.documents[0].id).toBe(attachmentId(doc));
    expect(a.chunks.length).toBeGreaterThan(0);
    expect(a.chunks.every((c) => c.resource === a.documents[0].id)).toBe(true);
    const fitted = calls;
    expect(fitted).toBeGreaterThan(0);
    // A different set — the image adds no document — builds a new index but re-tokenizes nothing.
    const c = await indexFor([image, doc]);
    expect(c).not.toBe(a);
    expect(c.documents.map((d) => d.id)).toEqual([attachmentId(doc)]);
    expect(calls).toBe(fitted);
    // The same root twice is one document.
    expect((await indexFor([doc, doc])).documents).toHaveLength(1);
  });

  it('a second document is searchable once it is available to the run, by id or title', async () => {
    const { store, doc } = makeFixture();
    const second = makeSecond(store);
    const indexFor = documentIndexer(store, wordTokenize);
    expect((await indexFor([doc])).documents).toHaveLength(1);
    const both = await indexFor([doc, second]);
    expect(both.documents.map((d) => d.meta.title)).toEqual(['Fixture Paper', 'Second Report']);
    expect(both.find('second report')?.id).toBe(attachmentId(second));
    expect(both.find(attachmentId(second))?.meta.title).toBe('Second Report');
    expect(both.find('nope')).toBeUndefined();
  });

  it('finds a document by its id before another by its title, and by a title with spaces around it', async () => {
    const { store, doc } = makeFixture();
    const later = makeSecond(store);
    const shadow = makeSecond(store, attachmentId(later));
    const spaced = makeSecond(store, '  Spaced Report  ');
    const index = await documentIndexer(store, wordTokenize)([doc, shadow, later, spaced]);
    expect(index.find(attachmentId(later))?.id).toBe(attachmentId(later));
    expect(index.find(attachmentId(shadow))?.id).toBe(attachmentId(shadow));
    expect(index.find('Spaced Report')?.id).toBe(attachmentId(spaced));
  });

  it('a document no name finds is answered with what is attached, each by the two names the lookup takes', async () => {
    const { store, doc } = makeFixture();
    const second = makeSecond(store);
    const both = await documentIndexer(store, wordTokenize)([doc, second]);
    const unknown = unknownDocument('Third', both);
    expect(unknown.error).toMatch(/^Unknown document: Third\./);
    expect(unknown.attached).toEqual([
      { document: 'Fixture Paper', id: attachmentId(doc) },
      { document: 'Second Report', id: attachmentId(second) },
    ]);
    // Whatever the answer names a document by, passed back, finds it.
    for (const named of unknown.attached) {
      expect(both.find(named.id)?.id).toBe(named.id);
      expect(both.find(named.document)?.id).toBe(named.id);
    }
  });

  it('a root that is not in the store throws naming the digest, and the failure is not remembered', async () => {
    const { store, doc } = makeFixture();
    const indexFor = documentIndexer(store, wordTokenize);
    const gone = { digest: 'sha256:' + 'e'.repeat(64), mediaType: MANIFEST_TYPE, size: 9 } as Attachment;
    await expect(indexFor([doc, gone])).rejects.toThrow(/sha256:e{12}… is not in the content store/);
    // The good document still indexes on its own afterwards.
    expect((await indexFor([doc])).documents).toHaveLength(1);
  });

  it('refuses two roots handed to a run that share a name, whatever each is, since a citation could not name one', async () => {
    const { store, doc } = makeFixture();
    const indexFor = documentIndexer(store, wordTokenize);
    const twin = { ...doc, digest: `${doc.digest.slice(0, 'sha256:'.length + 12)}${'f'.repeat(52)}` } as Attachment;
    await expect(indexFor([doc, twin])).rejects.toThrow(/two roots share the name/);
  });
});
