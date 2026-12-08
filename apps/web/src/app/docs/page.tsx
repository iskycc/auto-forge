import type { Metadata } from "next";
import { DocumentationHome } from "@/components/user-documentation/documentation-home";
import { findDocumentationArticle } from "@/lib/user-documentation/catalog";

export const metadata: Metadata = { title: "使用文档" };

export default function DocumentationPage() {
  return <DocumentationHome diagram={findDocumentationArticle("quick-start")!.diagram} />;
}
