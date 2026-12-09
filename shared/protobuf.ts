import Protobuf from "./generated/proto/longest_string/v1/transport_pb.js";
const { ApiError, CampaignListResponse, ConfigurationResponse } = Protobuf;

export const PROTOBUF_MEDIA_TYPE = "application/protobuf";
export const API_V1_PREFIX = "/api/v1";

type BinaryMessage = { serializeBinary(): Uint8Array };
type BinaryMessageConstructor<T> = { deserializeBinary(bytes: Uint8Array): T };

export class ProtobufTransportError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function encodeMessage(message: BinaryMessage): Uint8Array {
  return message.serializeBinary();
}

export function decodeMessage<T>(type: BinaryMessageConstructor<T>, bytes: Uint8Array): T {
  return type.deserializeBinary(bytes);
}

export function protobufResponse(message: BinaryMessage, status = 200): Response {
  return new Response(message.serializeBinary(), {
    status,
    headers: {
      "Content-Type": PROTOBUF_MEDIA_TYPE,
      "Cache-Control": "no-store, private",
      Pragma: "no-cache",
      Vary: "Cookie",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function decodeProtobufRequest<T>(request: Request, limit: number,
  type: BinaryMessageConstructor<T>): Promise<T> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== PROTOBUF_MEDIA_TYPE)
    throw new ProtobufTransportError(415, "unsupported_media_type", "Content-Type must be application/protobuf");
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))
    throw new ProtobufTransportError(413, "request_too_large", "request body too large");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > limit) throw new ProtobufTransportError(413, "request_too_large", "request body too large");
  try { return type.deserializeBinary(bytes); }
  catch { throw new ProtobufTransportError(400, "malformed_protobuf", "malformed Protobuf body"); }
}

export function protobufError(code: string, message: string, status: number, retryable = false): Response {
  const body = new ApiError().setCode(code).setMessage(message).setRetryable(retryable);
  return protobufResponse(body, status);
}

export function decodeCampaignList(bytes: Uint8Array): InstanceType<typeof CampaignListResponse> {
  return CampaignListResponse.deserializeBinary(bytes);
}

export function decodeConfiguration(bytes: Uint8Array): InstanceType<typeof ConfigurationResponse> {
  return ConfigurationResponse.deserializeBinary(bytes);
}

export function encodeGuestSessionRequest(): Uint8Array {
  return new Protobuf.GuestSessionRequest().serializeBinary();
}
