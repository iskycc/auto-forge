import { documentationSearchQuery, type DocumentationSummary } from "./model";

type SearchSection = {
  id: string;
  title: string;
  keywords: readonly string[];
  text: readonly string[];
};

export type DocumentationSearchIndex = ReadonlyMap<
  DocumentationSummary["topic"],
  { text: readonly string[]; sections: readonly SearchSection[] }
>;

export type DocumentationSearchResult = {
  article: DocumentationSummary;
  section?: Pick<SearchSection, "id" | "title">;
  excerpt?: string;
};

type RankedResult = { rank: number; result: DocumentationSearchResult };

export function searchDocumentation(
  summaries: readonly DocumentationSummary[],
  query: string,
  index: DocumentationSearchIndex,
): DocumentationSearchResult[] {
  const phrase = normalize(documentationSearchQuery(query)).trim().replace(/\s+/gu, " ");
  const words = phrase ? phrase.split(" ") : [];
  if (!words.length) return summaries.map((article) => ({ article }));

  const matches = (fields: readonly string[]) => {
    const text = normalize(fields.join(" "));
    return words.every((word) => text.includes(word));
  };

  return summaries
    .flatMap((article): RankedResult[] => {
      const page = index.get(article.topic);
      if (!page) return [];
      const articleTitleMatch = [article.label, article.title].some(
        (name) => normalize(name) === phrase,
      );
      const sectionHits = page.sections.flatMap(({ id, title, keywords, text }): RankedResult[] => {
        const names = [title, ...keywords];
        if (!matches([...names, ...text])) return [];
        const exactName = names.some((name) => normalize(name) === phrase);
        const rank = exactName ? 0 : matches(names) ? 2 : 3;
        const excerpt = matchingExcerpt(text, words);
        return [
          { rank, result: { article, section: { id, title }, ...(excerpt ? { excerpt } : {}) } },
        ];
      });
      if (articleTitleMatch) return [{ rank: 1, result: { article } }, ...sectionHits];
      if (sectionHits.length) return sectionHits;
      if (
        !matches([
          article.label,
          article.title,
          article.group,
          article.summary,
          ...article.keywords,
          ...page.text,
          ...page.sections.flatMap(({ title, keywords, text }) => [title, ...keywords, ...text]),
        ])
      )
        return [];

      const excerpt = matchingExcerpt([article.summary, ...page.text], words);
      return [
        {
          rank: 4,
          result: { article, ...(excerpt ? { excerpt } : {}) },
        },
      ];
    })
    .sort((left, right) => left.rank - right.rank)
    .map(({ result }) => result);
}

function matchingExcerpt(blocks: readonly string[], words: readonly string[]): string | undefined {
  const block =
    blocks.find((candidate) => words.every((word) => normalize(candidate).includes(word))) ??
    blocks.find((candidate) => words.some((word) => normalize(candidate).includes(word))) ??
    blocks[0];
  if (!block) return undefined;
  const normalized = normalize(block);
  const position = words.map((word) => normalized.indexOf(word)).find((index) => index >= 0) ?? 0;
  const start = Math.max(0, position - 24);
  const end = start + 100;
  return `${start ? "…" : ""}${block.slice(start, end)}${end < block.length ? "…" : ""}`;
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}
