import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { Context } from '@deepseek-ai/cordis';
import { PHONE_SCREEN_OBSERVATION_MAX_AGE_MS, validPhoneInputText } from './phone-authorization.js';
import { isPhoneDisplayAction, parsePhoneDisplayRequest, parseScopedPhoneDisplayCreate, PHONE_DISPLAY_ACTIONS, PHONE_INSTALLATION_ID } from './phone-display.js';

export interface PhoneToolConfig {
  readonly scopedDisplay?: boolean;
  readonly baseUrl: string;
  readonly token: string;
  readonly checkScreenshot?: (runtimeId: string, signal?: AbortSignal) => void;
  readonly saveScreenshot?: (runtimeId: string, bytes: Uint8Array, signal?: AbortSignal) => Promise<Awaited<ReturnType<Context['attachments']['saveImage']>>>;
}

export const PHONE_TOOL = 'muse_phone';

// The hosted model may propose a guarded click, but never receives a write proof.
export const PHONE_TOOL_READ_ACTIONS = [
  'status', 'screen.read', 'screen.ocr', 'screen.screenshot', 'wait.for',
  'app.list', 'display.status', 'shell.probe',
] as const;

/** 通过 Sonetto 后端的 HTTP 端点观察已连接的手机。 */
export function phoneTool(config: PhoneToolConfig): ToolDefinition {
  return {
    name: PHONE_TOOL,
    description: config.scopedDisplay
      ? '在明确选择的合成安装上申请一次 800×1200、240 DPI 虚拟屏创建。需要原任务中的用户批准。回执未知时查询原审批，不要重试。'
      : [
      '查看已连接手机。在本任务已获准的虚拟屏中，可申请逐次点击可见节点。设备声明支持时，标记 guardedScroll 或 guardedText 的节点可申请一次滚动或设置文字。',
      '密码输入框只支持 V2 观察中标记 guardedText 的文本替换，回报时省略口令值。',
      '本任务可分别申请创建、启动应用和释放虚拟屏。创建需要 width、height、densityDpi；启动需要 displayId、packageName；释放需要 displayId。服务根据任务选择虚拟屏，不会从工具输入接管物理屏。',
      '不同手机桥接实现支持的动作不同，先看 status 返回的 capabilities；没有声明的动作不能假定可用。',
      'RikkaHub 的 app.list 只列出原手机桥批准范围内已安装且可启动的应用；shell.probe 只报告 Shizuku 服务、权限和 UID，不执行 shell 命令，也不保证应用能在虚拟屏启动。',
      '先用 screen.read 查看活动窗口；如结果提供 observationId，可用 input.guarded_node_click 的 params 指定 observationId 和节点 index 发起确认。画面变化、过期或拒绝均须重新读取，不能自动重试。用 wait.for 等待可见文字或应用；用 screen.ocr 辅助识别文字。用户在手机允许后，screen.screenshot 可读取所选虚拟屏截图，params 必须指定 displayId。',
      '操作成功回执只说明手机系统接受了请求，不代表应用操作已完成；必须重新读屏核对效果。phone_result_unknown 表示未收到可信回执，不能据此声称完成或重试；phone_queue_timeout 表示未下发。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: config.scopedDisplay ? ['action', 'installationId', 'params'] : ['action'],
      properties: {
        ...(config.scopedDisplay ? { installationId: { type: 'string', description: '当前任务明确选择的安装编号。' } } : {}),
        action: { type: 'string', enum: config.scopedDisplay ? ['display.create'] : [...PHONE_TOOL_READ_ACTIONS.filter(action=>action!=='screen.screenshot' || config.saveScreenshot),
          ...PHONE_DISPLAY_ACTIONS, 'input.guarded_node_click', 'input.guarded_node_scroll', 'input.guarded_node_text'], description: '手机观察或申请一次虚拟屏操作。' },
        params: {
          type: 'object',
          additionalProperties: true,
          description: '节点操作传 observationId 和 index。滚动另传 direction（forward 或 backward），输入另传 text（替换输入框内容）。screen.read 和 screen.ocr 用 displayId。',
        },
        timeoutMs: { type: 'integer', minimum: 500, maximum: 60_000, description: '排队和等待手机回执的总时限，默认 20000。' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => {
        const result = value as { image?: Awaited<ReturnType<Context['attachments']['saveImage']>>; displayId?: number; package?: string };
        const action = args && typeof args === 'object' && 'action' in args ? args.action : undefined;
        return action === 'screen.screenshot' && result?.image ? [{ type: 'text', text: JSON.stringify({ displayId: result.displayId, package: result.package }) },
          { type: 'image', attachment: result.image }] : [{ type: 'text', text: JSON.stringify(value) }];
      },
    },
    async execute(args, exec) {
      const input = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
      const action = typeof input.action === 'string' ? input.action : '';
      const guarded = ['input.guarded_node_click', 'input.guarded_node_scroll', 'input.guarded_node_text'].includes(action);
      const display = isPhoneDisplayAction(action);
      if (!guarded && !display && !(PHONE_TOOL_READ_ACTIONS as readonly string[]).includes(action)) {
        throw new Error('phone_action_unavailable: 此工具目前只允许读取手机状态，不会下发操作');
      }
      const params = input.params && typeof input.params === 'object' && !Array.isArray(input.params)
        ? input.params as Record<string, unknown>
        : {};
      const runtimeId = exec.agent?.session.id;
      if (!runtimeId || ((guarded || display) && !exec.callId)) throw new Error('no_active_turn: 手机操作需要本任务');
      const installationId = input.installationId;
      if (config.scopedDisplay) {
        parseScopedPhoneDisplayCreate(action, params);
        if (typeof installationId !== 'string' || !PHONE_INSTALLATION_ID.test(installationId))
          throw new Error('invalid_phone_target');
      } else if (display) parsePhoneDisplayRequest(action, params);
      if (action === 'screen.screenshot' && (!config.saveScreenshot || !config.checkScreenshot ||
        Object.keys(params).some(key => key !== 'displayId') || !Number.isSafeInteger(params.displayId) || Number(params.displayId) <= 0))
        throw new Error('invalid_phone_request: 截图需要当前回合和已选虚拟屏');
      const kind = action === 'input.guarded_node_scroll' ? 'scroll' : action === 'input.guarded_node_text' ? 'text' : 'click';
      const keys = kind === 'scroll' ? ['observationId', 'index', 'displayId', 'direction'] : kind === 'text' ? ['observationId', 'index', 'displayId', 'text'] : ['observationId', 'index', 'displayId'];
      if (guarded && (Object.keys(params).some(key => !keys.includes(key)) ||
        typeof params.observationId !== 'string' || !Number.isSafeInteger(params.index) || Number(params.index) < 0 ||
        (params.displayId !== undefined && (!Number.isSafeInteger(params.displayId) || Number(params.displayId) < 0)) ||
        (kind === 'scroll' && params.direction !== 'forward' && params.direction !== 'backward') ||
        (kind === 'text' && !validPhoneInputText(params.text)) ||
        !exec.callId)) throw new Error('invalid_phone_request: 操作需要当前画面、控件编号和有效参数');
      const timeoutMs = Number.isInteger(input.timeoutMs)
        ? Math.min(60_000, Math.max(500, Number(input.timeoutMs)))
        : 20_000;
      // The owner can decide until the observation expires, then the phone may need
      // up to 20 seconds to return its execution receipt.
      const deadline = guarded || display ? PHONE_SCREEN_OBSERVATION_MAX_AGE_MS + 28_000 : timeoutMs + 5_000;
      const signal = exec.signal
        ? AbortSignal.any([exec.signal, AbortSignal.timeout(deadline)])
        : AbortSignal.timeout(deadline);
      if (signal.aborted) throw new Error('phone_cancelled: 命令未提交');
      if (action === 'screen.screenshot') config.checkScreenshot!(exec.agent!.session.id, signal);
      const missingReceipt = () => new Error('phone_result_unknown: 没有收到桥接服务的可信回执；命令可能已提交，不要重试，请先查状态');
      let response: Response;
      let text: string;
      try {
        const endpoint = guarded ? 'guarded-click' : display ? 'display-proposal' : 'execute';
        response = await fetch(`${config.baseUrl}/v1/phone/${endpoint}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.token}`,
          },
          body: JSON.stringify(guarded ? { runtimeId, callId: exec.callId, observationId: params.observationId, index: params.index,
            ...(params.displayId !== undefined ? { displayId: params.displayId } : {}),
            ...(kind === 'scroll' ? { operation: kind, direction: params.direction } : kind === 'text' ? { operation: kind, text: params.text } : {}) }
            : display ? { runtimeId, callId: exec.callId, action, params,
              ...(config.scopedDisplay ? { installationId } : {}) } : { runtimeId, action, params, timeoutMs }),
          signal,
        });
        text = await response.text();
      } catch {
        throw missingReceipt();
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw missingReceipt();
      }
      if (!response.ok) {
        const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
        if (typeof record.error !== 'string') throw missingReceipt();
        const code = record.error;
        const message = typeof record.message === 'string' ? record.message : code;
        throw new Error(`${code}: ${message}`);
      }
      if (action === 'screen.screenshot') {
        const frame = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
        if (frame.displayId !== params.displayId || frame.mimeType !== 'image/jpeg' || typeof frame.package !== 'string' || typeof frame.data !== 'string')
          throw new Error('screenshot_invalid: 截图回执无效');
        const bytes = Buffer.from(frame.data, 'base64');
        if (bytes.length < 4 || bytes.length > 1024 * 1024 || bytes.toString('base64') !== frame.data ||
          bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9)
          throw new Error('screenshot_invalid: 截图格式无效');
        const image = await config.saveScreenshot!(exec.agent!.session.id, bytes, signal);
        return { displayId: frame.displayId, package: frame.package, image };
      }
      return payload;
    },
  };
}
