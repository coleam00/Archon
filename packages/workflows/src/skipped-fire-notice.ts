import {
  requestingRun,
  type ResourceStartDisposition,
  type ResourceStartIntent,
  type SourceReceiptInput,
} from './schemas/resource-start';
import { workflowNoticeDataSchema, WORKFLOW_NOTICE_LIMITS } from './workflow-notice';

/** The notice a run gets when a fire it made was dropped; null when no run made it. */
export function skippedFireNotice(
  receipt: Pick<SourceReceiptInput, 'deliveryId' | 'sourceActor'>,
  binding: Pick<ResourceStartIntent, 'resource' | 'overlap'> & { bindingId: string },
  disposition: ResourceStartDisposition
) {
  const source = requestingRun(receipt.sourceActor);
  if (receipt.deliveryId === null || source === null || disposition.status !== 'skipped')
    return null;
  const label = (value: string): string => {
    const parts = Array.from(value, char =>
      /[\u0000-\u001f\u007f-\u009f]/u.test(char)
        ? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
        : char
    );
    const printable = parts.join('');
    const max = WORKFLOW_NOTICE_LIMITS.labelValueLength;
    if (printable.length <= max) return printable;
    let prefix = '';
    for (const part of parts) {
      if (prefix.length + part.length >= max) break;
      prefix += part;
    }
    return `${prefix}…`;
  };
  return {
    runId: source.runId,
    data: workflowNoticeDataSchema.parse({
      text: 'Trigger fire dropped, not queued (overlap=skip).',
      node: null,
      labels: {
        kind: 'trigger_fire_skipped',
        binding: label(binding.bindingId),
        resource: label(binding.resource),
        overlap: binding.overlap,
        blocker_kind: disposition.blocker.kind,
        blocker: label(disposition.blocker.id),
        delivery: label(receipt.deliveryId),
      },
    }),
  };
}
