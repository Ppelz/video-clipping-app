import "server-only";
import { aiCapabilitiesSchema, type AiCapabilities } from "@clipping/shared";
import { getEnv } from "../env";
import { capabilitiesFromHeartbeats } from "../heartbeats";

/**
 * Which AI services the processor has configured, or null if it can't be asked. Asks over HTTP
 * when PROCESSOR_URL is set, and otherwise (or if that fails) reads the processor's heartbeat.
 */
export async function getCapabilities(): Promise<AiCapabilities | null> {
  const { PROCESSOR_URL } = getEnv();
  try {
    if (PROCESSOR_URL) {
      try {
        const response = await fetch(new URL("/capabilities", PROCESSOR_URL), {
          cache: "no-store",
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) throw new Error(`Processor responded ${response.status}`);
        return aiCapabilitiesSchema.parse(await response.json());
      } catch (error) {
        console.error(
          "[analysis] Could not ask the processor what it supports:",
          error instanceof Error ? error.message : error,
        );
      }
    }
    return await capabilitiesFromHeartbeats();
  } catch (error) {
    console.error(
      "[analysis] Could not read the processor's heartbeat:",
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}
