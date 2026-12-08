"use client";

import { createContext, useContext } from "react";
import type { DocumentationSearchResult } from "@/lib/user-documentation/search";

type DocumentationSearchState = {
  query: string;
  status: "idle" | "loading" | "failed" | "ready";
  results: readonly DocumentationSearchResult[];
};

export const DocumentationSearchContext = createContext<DocumentationSearchState | null>(null);

export function useDocumentationSearch(): DocumentationSearchState {
  const search = useContext(DocumentationSearchContext);
  if (!search) throw new Error("Documentation search requires the documentation layout.");
  return search;
}
