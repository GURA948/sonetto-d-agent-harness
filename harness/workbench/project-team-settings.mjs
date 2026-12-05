// Installed in the bundled settings renderer by the fused Workbench main process.
export const projectTeamSettings = String.raw`
(project) => {
  if (!document.body || window.__sonettoTeamInstalled) return;
  window.__sonettoTeamInstalled = true;

  const strategies = {inherit:'继承默认', fixed:'指定模型', gura:'gura 自行选择'};
  const levels = {off:'关闭', minimal:'极低', low:'低', medium:'中', high:'高', xhigh:'很高', max:'最高'};
  const templates = {readonly:'只读分析与协作', implement:'项目实现', review:'独立验收'};
  const waiting = new Map();
  const drafts = new Map();
  window.__sonettoTakeTeamPayload = id => {
    const payload = drafts.get(id);
    drafts.delete(id);
    return payload;
  };
  window.__sonettoTeamResolve = (id, result) => waiting.get(id)?.(result);

  function request(op, payload) {
    const id = 'team-' + crypto.randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => finish({ok:false,error:'请求超时，请检查项目连接后重试。'}), payload ? 40000 : 12000);
      function finish(result) {
        clearTimeout(timer);
        waiting.delete(id);
        drafts.delete(id);
        resolve(result);
      }
      waiting.set(id, finish);
      if (payload) drafts.set(id, payload);
      console.log('SONETTO_TEAM_REQUEST ' + JSON.stringify({id, op}));
    });
  }

  function element(tag, classes, text) {
    const node = document.createElement(tag);
    node.className = classes;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(label, kind = 'secondary') {
    const style = kind === 'primary' ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'border border-border bg-surface text-foreground hover:bg-surface-hover';
    const node = element('button', 'rounded-lg px-3 py-2 text-ui-base font-medium focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ' + style, label);
    node.type = 'button';
    return node;
  }
  function field(form, label, key, tag, options = {}) {
    const row = element('label','flex min-w-0 flex-col gap-2 text-ui-base text-foreground',label);
    const control = element(tag,'min-w-0 w-full rounded-lg border border-border bg-background px-3 py-2 text-ui-base text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50');
    Object.assign(control,{name:key,...options});
    row.append(control);
    form.append(row);
    return {row,control};
  }
  function setOptions(control, pairs, selected) {
    control.replaceChildren(...pairs.map(([value,label])=>new Option(label,value)));
    control.value = pairs.some(([value])=>value===selected) ? selected : pairs[0]?.[0] ?? '';
  }

  let mounted;
  function showList(state, focusCode) {
    const {group,catalog,search} = state;
    if (!group.isConnected || mounted!==state) return;
    state.editing = false;
    state.query = search.value;
    group.replaceChildren();
    const actions = element('div','flex flex-wrap items-center justify-between gap-3 px-1');
    const identity = element('div','min-w-0');
    identity.append(element('h3','text-ui-base font-semibold text-foreground','gura开发小组'),
      element('p','mt-1 break-words text-ui-sm text-foreground-subtle','当前项目 · ' + project));
    const add = button('新建智能体','primary');
    add.dataset.sonettoTeamCreate = 'true';
    add.disabled = !catalog;
    add.addEventListener('click',()=>showForm(state));
    actions.append(identity,add);
    group.append(actions);
    if (state.notice) {
      const notice = element('p','px-1 text-ui-sm text-foreground-subtle',state.notice);
      notice.setAttribute('role','status');
      group.append(notice);
    }
    if (!catalog) {
      const message = element('p','text-ui-base text-foreground-subtle',state.error || '正在读取项目组员…');
      message.setAttribute('role','status');
      group.append(message);
      if (state.error) {
        const retry = button('重试');
        retry.addEventListener('click',()=>load(state));
        group.append(retry);
      }
      return;
    }
    const query = search.value.trim().toLowerCase();
    const roles = catalog.roles.filter(role => [role.name,role.code,role.purpose].some(value=>value?.toLowerCase().includes(query)));
    const list = element('ul','overflow-hidden rounded-xl bg-surface');
    let restore;
    roles.forEach((role,index)=>{
      const row = element('li','flex flex-wrap items-center justify-between gap-3 px-4 py-3' + (index ? ' border-t border-border' : ''));
      const copy = element('div','min-w-0');
      const model = role.modelStrategy==='fixed' ? role.model : strategies[role.modelStrategy];
      copy.append(element('p','break-words text-ui-base font-medium text-foreground',role.name),
        element('p','mt-1 break-words text-ui-sm text-foreground-subtle',[role.code,model,levels[role.reasoningLevel]].filter(Boolean).join(' · ')),
        element('p','mt-1 break-words text-ui-sm text-foreground-subtle',role.purpose));
      const edit = button('编辑');
      edit.setAttribute('aria-label','编辑 ' + role.name);
      edit.dataset.sonettoTeamEdit = role.code;
      edit.addEventListener('click',()=>showForm(state,role));
      if (role.code===focusCode) restore = edit;
      row.append(copy,edit);
      list.append(row);
    });
    if (roles.length) group.append(list);
    else group.append(element('p','px-1 text-ui-base text-foreground-subtle',query ? '当前项目没有匹配的组员。' : '当前项目还没有组员。'));
    if (focusCode !== undefined) (restore ?? add).focus();
  }

  async function load(state, focusCode) {
    state.error = '';
    state.catalog = null;
    showList(state);
    const response = await request('roleSettings');
    if (mounted!==state) return;
    state.catalog = response.ok ? response.data : null;
    state.error = response.ok ? '' : '暂时无法读取项目组员配置。' + response.error;
    showList(state,focusCode);
  }

  function showForm(state,role) {
    const {group,catalog} = state;
    state.editing = true;
    state.notice = '';
    group.replaceChildren(element('h3','text-ui-base font-semibold text-foreground',role ? '编辑 ' + role.name : '在 gura开发小组新建智能体'),
      element('p','break-words text-ui-sm text-foreground-subtle','当前项目 · ' + project));
    const form = element('form','space-y-4 rounded-xl bg-surface p-4');
    form.dataset.sonettoTeamForm = role ? 'edit' : 'create';
    group.append(form);
    if (!role) {
      field(form,'显示名称','name','input',{required:true,maxLength:80});
      field(form,'稳定代号','code','input',{required:true,maxLength:31,pattern:'[a-z][a-z0-9\\-]{1,30}',placeholder:'如 csv-reviewer',title:'以小写字母开头，使用 2–31 个小写字母、数字或连字符'});
      field(form,'职责说明','purpose','input',{required:true,maxLength:300});
      setOptions(field(form,'工具模板','toolTemplate','select').control,Object.entries(templates),'readonly');
    }
    const instructions = field(form,'系统提示词','instructions','textarea',{rows:6,maxLength:4000,required:!role,value:role?.instructions ?? ''}).control;
    const choices = catalog.models.map(item=>[item.id,item.id]);
    if (role) {
      const strategy = field(form,'模型策略','modelStrategy','select').control;
      const model = field(form,'模型','model','select');
      const effort = field(form,'推理强度','reasoningLevel','select').control;
      setOptions(strategy,Object.entries(strategies),role.modelStrategy);
      const unavailableModel = role.model && !choices.some(([id])=>id===role.model);
      setOptions(model.control,unavailableModel ? [...choices,[role.model,role.model + '（暂不可用）']] : choices,role.model ?? catalog.defaultModel);
      function updateEffort(preferred, retainUnavailable = false) {
        const modelId = strategy.value==='fixed' ? model.control.value : catalog.defaultModel;
        const available = strategy.value==='gura' ? catalog.models : catalog.models.filter(item=>item.id===modelId);
        const accepted = Object.keys(levels).filter(level=>available.some(item=>item.reasoningLevels.includes(level)));
        model.row.hidden = strategy.value!=='fixed';
        const options = [['','使用模型默认'],...accepted.map(level=>[level,levels[level]])];
        if (retainUnavailable && preferred && !accepted.includes(preferred)) options.push([preferred,(levels[preferred] ?? preferred) + '（暂不可用）']);
        setOptions(effort,options,preferred);
      }
      strategy.addEventListener('change',()=>updateEffort(effort.value));
      model.control.addEventListener('change',()=>updateEffort(effort.value));
      updateEffort(role.reasoningLevel ?? '',true);
    } else {
      setOptions(field(form,'模型','model','select').control,[['gateway-default','继承默认'],...choices],'gateway-default');
    }
    const status = element('p','text-ui-sm text-foreground-subtle');
    status.setAttribute('role','status');
    const buttons = element('div','flex flex-wrap justify-end gap-2');
    const cancel = button('取消');
    const save = button(role ? '保存' : '创建智能体','primary');
    save.type = 'submit';
    let stale = false;
    const back = () => stale ? void load(state,role.code) : showList(state,role?.code ?? '');
    cancel.addEventListener('click',back);
    form.addEventListener('keydown',event=>{
      if (event.key==='Escape' && !save.disabled) { event.stopPropagation(); back(); }
    });
    let createRequest;
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      if (save.disabled) return;
      const values = Object.fromEntries(new FormData(form));
      let payload;
      if (role) {
        payload = {code:role.code,expectedVersion:role.version,instructions:values.instructions,modelStrategy:values.modelStrategy,
          model:values.modelStrategy==='fixed' ? values.model : null,reasoningLevel:values.reasoningLevel || null};
      } else {
        const {instructions,...fields} = values;
        const intent = JSON.stringify(values);
        if (createRequest?.intent!==intent) createRequest = {intent,id:crypto.randomUUID()};
        payload = {...fields,instruction:instructions,requestId:createRequest.id};
      }
      const controls = [...form.elements];
      controls.forEach(control=>{ control.disabled = true; });
      status.textContent = role ? '正在保存…' : '正在创建…';
      const result = await request(role ? 'saveRoleSettings' : 'createRole',payload);
      if (mounted!==state || !form.isConnected) return;
      controls.forEach(control=>{ control.disabled = false; });
      if (result.ok) {
        state.notice = role ? '已保存配置。' : '已创建智能体。';
        await load(state,payload.code);
      } else {
        stale = Boolean(role && result.error.includes('role_version_conflict'));
        status.textContent = stale ? '此智能体已在另一处更新。可复制当前草稿，返回列表后重新打开。' : result.error;
      }
    });
    buttons.append(cancel,save);
    form.append(status,buttons);
    form.querySelector('input,textarea')?.focus();
  }

  function place() {
    const page = document.querySelector('[data-testid=settings-page]');
    const active = page?.querySelector('[data-testid=settings-section-nav-subagents][aria-current=page]');
    const search = active ? page.querySelector('main input[type=search]') : null;
    const toolbar = search?.closest('div.flex.flex-wrap.items-center.gap-3');
    if (mounted && mounted.toolbar===toolbar && mounted.group.isConnected) {
      if (!mounted.editing && mounted.query!==search.value) {
        mounted.query = search.value;
        showList(mounted);
      }
      return;
    }
    mounted?.group.remove();
    mounted = undefined;
    if (!toolbar) return;
    const group = element('section','space-y-4');
    group.dataset.sonettoTeamSettings = 'true';
    group.setAttribute('aria-label','gura开发小组');
    toolbar.after(group);
    mounted = {toolbar,search,group,query:search.value,catalog:null,editing:false};
    search.addEventListener('input',place);
    void load(mounted);
  }
  new MutationObserver(place).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['aria-current']});
  place();
}
`;
