function bootSample() {
  return { version: 2, provider: "Microsoft-Windows-Kernel-General",
    providerGuid: "{a68ca8b7-004f-d7b6-a698-07e2de0f1f5d}", channel: "System", eventId: 12,
    bootRecordId: 1, bootStartTime: "1970-01-01T00:00:00.1000000Z",
    cimBootTime: "1970-01-01T00:00:00.1000000Z", adjustments: [] };
}
module.exports = { bootSample };
