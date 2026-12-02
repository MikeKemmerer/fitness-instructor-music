declare module 'signalsmith-stretch' {
  export interface StretchNode extends AudioWorkletNode {
    addBuffers(buffers: Float32Array[], transfer?: Transferable[]): Promise<number>;
    schedule(value: {
      input: number;
      output: number;
      outputTime: number;
      rate: number;
      active: boolean;
    }): Promise<unknown>;
  }

  export default function createStretch(
    context: BaseAudioContext,
    options?: AudioWorkletNodeOptions,
  ): Promise<StretchNode>;
}
