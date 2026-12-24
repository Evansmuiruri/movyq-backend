import { handleCaptureRequest } from "./capture.ts";

Deno.test("capture routes require a profile and parse voice locally", async () => {
  const anonymous = await handleCaptureRequest(
    new Request("https://example.test/capture/status"),
    "/capture/status",
    null,
  );
  if (anonymous?.status !== 401) {
    throw new Error(
      "Expected capture status to require an authenticated profile.",
    );
  }

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("AI fetch must remain mocked in capture tests.");
  };
  try {
    const formResponse = await handleCaptureRequest(
      new Request("https://example.test/capture/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text:
            "amount two thousand five hundred quantity three notes feed for cows",
          fields: [
            { name: "amount", type: "number" },
            { name: "quantity", type: "number" },
            { name: "notes", type: "textarea" },
          ],
        }),
      }),
      "/capture/extract",
      { id: 42 },
    );
    const form = await formResponse?.json();
    if (
      formResponse?.status !== 200 || form?.engine !== "local" ||
      form?.values?.amount !== 2500 || form?.values?.quantity !== 3 ||
      form?.values?.notes !== "feed for cows"
    ) {
      throw new Error(
        `Unexpected local form extraction: ${JSON.stringify(form)}`,
      );
    }

    const saleResponse = await handleCaptureRequest(
      new Request("https://example.test/capture/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "sale_items",
          text: "2 sugar 1 flour",
        }),
      }),
      "/capture/extract",
      { id: 42 },
    );
    const sale = await saleResponse?.json();
    if (
      saleResponse?.status !== 200 || sale?.engine !== "local" ||
      sale?.items?.length !== 2 || sale.items[0].name !== "sugar" ||
      sale.items[0].quantity !== 2 || sale.items[1].name !== "flour"
    ) {
      throw new Error(
        `Unexpected local sale extraction: ${JSON.stringify(sale)}`,
      );
    }

    const invalidImageResponse = await handleCaptureRequest(
      new Request("https://example.test/capture/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "image",
          media_type: "image/svg+xml",
          image: "aGVsbG8=",
        }),
      }),
      "/capture/extract",
      { id: 42 },
    );
    if (invalidImageResponse?.status !== 400) {
      throw new Error("Expected unsupported image media types to be rejected.");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
