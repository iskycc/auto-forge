import { documentationArticles } from "./catalog";
import type { DocumentationSearchIndex } from "./search";

export const documentationSearchIndex: DocumentationSearchIndex = new Map(
  documentationArticles.map(({ topic, diagram, sections }) => [
    topic,
    {
      text: [
        diagram.title,
        diagram.caption,
        ...diagram.nodes.flatMap(({ title, detail }) => [title, detail]),
      ],
      sections: sections.map(({ id, title, keywords, paragraphs, steps, table, note, links }) => ({
        id,
        title,
        keywords: keywords ?? [],
        text: [
          ...(paragraphs ?? []),
          ...(steps?.flatMap(({ title, detail }) => [detail, title]) ?? []),
          ...(table ? [...table.columns, ...table.rows.flat()] : []),
          ...(note ? [note.title, note.description] : []),
          ...(links?.map(({ label }) => label) ?? []),
        ],
      })),
    },
  ]),
);
