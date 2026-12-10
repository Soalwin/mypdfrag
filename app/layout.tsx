import type { Metadata } from "next";
import "./styles.css";

export const metadata: Metadata = {
  title: "Document Chat",
  description: "A private workspace for asking questions about your PDFs.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
