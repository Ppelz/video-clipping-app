"use client";

import { useEffect } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="mx-auto max-w-sm space-y-4 p-4 pt-16">
      <Alert variant="destructive">
        Something went wrong.{error.digest ? ` Reference: ${error.digest}` : ""}
      </Alert>
      <Button onClick={reset}>Try again</Button>
    </main>
  );
}
