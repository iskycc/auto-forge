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

export function searchDocumentation(
  summaries: readonly DocumentationSummary[],
  query: string,
  index: DocumentationSearchIndex,
): DocumentationSearchResult[] {
  const words = normalize(documentationSearchQuery(query)).split(/\s+/u).filter(Boolean);
  if (!words.length) return summaries.map((article) => ({ article }));

  return summaries.flatMap((article) => {
    const page = index.get(article.topic);
    if (!page) return [];
    const matches = (fields: readonly string[]) => {
      const text = normalize(fields.join(" "));
      return words.every((word) => text.includes(word));
    };
    const section =
      page.sections.find(({ title }) => matches([title])) ??
      page.sections.find(({ keywords }) => matches(keywords)) ??
      page.sections.find(({ title, keywords, text }) => matches([title, ...keywords, ...text]));
    if (
      !section &&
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

    const excerpt = matchingExcerpt(section?.text ?? page.text, words);
    return [
      {
        article,
        ...(section ? { section: { id: section.id, title: section.title } } : {}),
        ...(excerpt ? { excerpt } : {}),
      },
    ];
  });
}

function matchingExcerpt(blocks: readonly string[], words: readonly string[]): string | undefined {
  const block =
    blocks.find((candidate) => words.every((word) => normalize(candidate).includes(word))) ??
    blocks.find((candidate) => words.some((word) => normalize(candidate).includes(word)));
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
