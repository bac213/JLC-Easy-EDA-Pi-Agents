interface EdaIFrameProps {
  maximizeButton?: boolean;
  minimizeButton?: boolean;
  minimizeStyle?: 'collapsed' | 'constricted';
  grayscaleMask?: boolean;
  title?: string;
  x?: number;
  y?: number;
}

interface EdaGlobal {
  sys_IFrame: {
    openIFrame(
      htmlFileName: string,
      width?: number,
      height?: number,
      id?: string,
      props?: EdaIFrameProps,
    ): Promise<boolean>;
    closeIFrame?(id?: string): Promise<boolean>;
  };
  sys_Window?: {
    open?(url: string, target?: unknown): Promise<unknown> | void;
  };
  sys_WebSocket: {
    register(
      id: string,
      serviceUri: string,
      receiveMessageCallFn?: (event: MessageEvent<string>) => void | Promise<void>,
      connectedCallFn?: () => void | Promise<void>,
      protocols?: string | string[],
    ): void;
    send(id: string, message: string): void;
    close?(id: string): void;
  };
  sys_Message?: {
    showToastMessage?(message: string, messageType?: number, timer?: number): void;
  };
  [key: string]: unknown;
}

declare const eda: EdaGlobal;
