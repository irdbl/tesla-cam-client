import protobuf from 'protobufjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const protoPath = path.join(__dirname, '..', 'hermes.proto');

const root = await protobuf.load(protoPath);

export const ProtoMessage = root.lookupType('tesla.proto.ProtoMessage');
export const RoutableMessage = root.lookupType('tesla.proto.RoutableMessage');
export const SessionInfo = root.lookupType('tesla.proto.SessionInfo');
export const Action = root.lookupType('tesla.proto.Action');
export const Response = root.lookupType('tesla.proto.Response');
export const MessageFaultEnum = root.lookupEnum('tesla.proto.MessageFault_E');
export const OperationStatusEnum = root.lookupEnum('tesla.proto.OperationStatus_E');

export function enumName(enumObj, value) {
  if (!enumObj || value == null) return '';
  const valuesById = enumObj.valuesById || {};
  return valuesById[value] || '';
}
