# Prompt para configurar o AstraChat no fazer_ai_agents

## Objetivo

Configure o agente existente `[AGENTE]`, no tenant `[TENANT]`, para atender clientes pelo WhatsApp usando a agenda e o Kanban do AstraChat. Avalie também quais recursos do Synapse fazem sentido para esse agente e quais pertencem a um agente interno. Use o console ou a API administrativa do fazer_ai_agents. O trabalho é de configuração.

## 1. Inspecione o agente antes de salvar

- Confirme o tenant, o ID do agente, a caixa de WhatsApp vinculada e se ela pertence à mesma conta AstraChat usada pelas ferramentas. Identifique o ambiente, a URL HTTPS, o ID da conta, o fuso da agenda e os funis e etapas autorizados. Se faltar acesso, informe o dado ou a permissão específica.
- Leia o prompt, as configurações de comportamento, os guardrails, o redirecionamento, o modo de teste e as permissões atuais. Preserve as configurações existentes e acrescente apenas as instruções relacionadas às novas ferramentas.
- Se o agente for a Maria, use o inventário fornecido como referência e confira quais ferramentas aparecem com o nome efetivo no agente. Preserve Google Drive, Asaas e conhecimento conforme as concessões atuais. Não habilite `open_case_in_inbox`, Google Calendar ou MCP por inferência. Não dependa de `set_labels` até confirmar que o runtime da instância realmente a oferece.
- Confira as ferramentas HTTP já definidas e suas referências. Uma definição pertence ao tenant e pode ser usada por vários agentes. Reutilize apenas quando a definição e a credencial forem adequadas. Crie uma definição separada quando a mudança afetaria outros agentes.
- No console, use **Agentes → agente → Ferramentas → Ferramentas HTTP**. Confira que a definição está habilitada e selecionada para esse agente. Pela API, consulte `/api/v1/tools` e leia `/api/v1/agents/{id}/tool-selections`. O `PUT` de seleções substitui o conjunto inteiro. Reenvie as concessões existentes junto das novas entradas `{ "source": "HTTP", "toolDefinitionId": "ID" }`, usando `expectedUpdatedAt` da leitura quando disponível. Em caso de 409, releia antes de reaplicar.

## 2. Configure a conexão HTTP

- Use a credencial de cofre `chatwoot_api_token` com token pessoal de um usuário autorizado na conta AstraChat. Ela injeta `api-access-token`. O token do AgentBot tem acesso restrito e não serve para esses módulos. Confirme que o acesso à API está habilitado na conta e que o usuário tem as permissões dos módulos. Para Synapse, confira também `synapse_module` em funções personalizadas e o perfil efetivo para cada ação.
- Fixe o host na URL e em `allowedHosts`. Fixe o ID da conta na URL. Use campos de IA somente para entradas que variam durante o atendimento. No corpo JSON, prefira os campos chave/valor com `{{variavel}}` e tipos no esquema. Use a projeção de resposta para retornar apenas os campos necessários e marque como sensíveis as ferramentas com dados pessoais. Mantenha credenciais no cofre.
- Use `{{contact_id}}`, `{{contact_phone}}` e `{{conversation_id}}` quando disponíveis na conversa real. `contact_id` é o ID do contato no AstraChat, não o `patient_id`. `conversation_id` é o ID exibido, usado por `cards/for_conversation` e pelo vínculo `chatwoot_conversation_id` dos appointments. Se o contexto faltar, interrompa a ação que depende dele.

## 3. Agenda e appointments

O [roteiro de homologação](../_bmad-output/plan-astrachat-atendimentos.md#4-homologação-e-liberação) reúne a preparação da caixa de teste, os cenários de aceite e os passos para interromper a escrita.

Para o piloto, cadastre **AstraChat · Atendimentos** nas integrações do Agents. Selecione a conta conectada e uma credencial `chatwoot_api_token` com a mesma URL base. Use **Verificar acesso de leitura** para consultar o catálogo de serviços. Ao adicionar a integração ao agente, o painel concede as ferramentas de consulta. Em homologação, revise as concessões já salvas e ative **Agendar** individualmente. Use uma versão do AstraChat com a rota `by_contact` e a migration de chaves idempotentes. O AstraChat cria ou reaproveita o paciente da conversa junto com a reserva. O Agents exige confirmação explícita do cliente e registra o agendamento confirmado localmente. Os lembretes ficam no AstraChat. Se o resultado de uma escrita ficar incerto, confira a agenda antes de autorizar outra tentativa.

Em **Recursos → Integrações**, abra **Revisar permissões** na integração AstraChat. Confira quais agentes têm **Agendar**, **Cancelar agendamentos**, **Remarcar agendamentos** ou **Confirmar presença**. A lista inclui concessões salvas de agentes desativados ou em modo de teste. Clique no nome do agente para abrir **Ferramentas** e manter somente as operações aprovadas para ele.

Use **Consultar agendamentos do cliente** para responder sobre reservas já feitas. A ferramenta lê a agenda atual do AstraChat para o paciente vinculado ao contato da conversa. Por padrão, consulta os próximos 30 dias. Revise agentes já configurados e conceda a nova consulta, quando desejado.

Para permitir cancelamento pelo agente, ative **Cancelar agendamentos** separadamente. A versão do AstraChat deve oferecer `PATCH /appointments/{id}/cancel_for_contact`. O cliente deve confirmar qual reserva futura quer cancelar. O agente usa o horário da consulta e encaminha à equipe se o resultado ficar incerto.

Para permitir remarcação, ative **Remarcar agendamentos** separadamente. Use uma versão do AstraChat com `PATCH /appointments/{id}/reschedule_for_contact`. O agente consulta a reserva e a disponibilidade, mantém serviço e profissional e pede confirmação do novo horário. Se o horário for ocupado antes da escrita, o agente consulta novas opções.

Para registrar a confirmação do cliente de que vai comparecer, ative **Confirmar presença** separadamente. A versão do AstraChat deve oferecer `PATCH /appointments/{id}/confirm_for_contact`. A ferramenta atua sobre a reserva futura que o cliente identificou e mantém o horário e o profissional.

A reconciliação automática usa `GET /appointments/reconciliation` para atualizar em lotes as reservas que o Agents já conhece. Com a integração habilitada e permissão de leitura, um cancelamento confirmado na agenda encerra o registro local e libera a pausa de follow-ups na rodada em que for encontrado. Para consultar uma reserva criada pela recepção, use **Consultar agendamentos do cliente**.

As rotas abaixo são referência para configuração HTTP e para as operações posteriores ao piloto.

Use a base `/api/v1/accounts/{conta}/kanban`. Os corpos abaixo são JSON com campos no nível raiz.

| Operação | Método e caminho | Entradas e resultado |
|---|---|---|
| Serviços e profissionais | `GET /appointment_services?active=true` e `GET /practitioners?active=true` | Use os IDs retornados. |
| Convênios | `GET /health_plans` | Use apenas registros com `is_active=true`. Confirme a cobertura para o profissional quando ela for necessária para a reserva. |
| Identificar paciente | `GET /patients/by_phone` | Envie `phone={{contact_phone}}`. A rota busca pelos últimos oito dígitos. Confira o vínculo `chatwoot_contact_id` ou o número completo antes de usar o resultado. Em caso de divergência, encaminhe para revisão. |
| Criar ou reaproveitar paciente | `POST /patients/from_contact` | Envie `contact_id={{contact_id}}` quando for necessário cadastrar o paciente para a reserva. Use `data.id` nas operações de agenda. |
| Consultar horários | `GET /appointments/availability` | Envie `practitioner_id`, `service_id` e `date` em `AAAA-MM-DD`. Use `data[].iso` para a reserva. |
| Consultar reservas | `GET /appointments` | Exija `patient_id` verificado, `from` e `to` para manter o contrato da Maria. A API também aceita `status`, `service_id` e `practitioner_id`. |
| Agendar | `POST /appointments` | Envie `patient_id`, `practitioner_id`, `service_id`, `appointment_at` com fuso explícito e, se disponível, `chatwoot_conversation_id` da conversa. Use `status=scheduled`. Quando aplicável, envie `health_plan_id` e `notes`. |
| Consultar motivos | `GET /appointment_reasons?kind=cancelled&active=true` | Use um motivo cadastrado quando exigido pela operação da conta. |
| Cancelar | `PATCH /appointments/{appointment_id}/cancel` | Confirme que a reserva pertence ao paciente. Exija o motivo para manter o comportamento da Maria. Envie `reason_id` quando selecionado ou `cancel_reason` em texto conforme a regra da conta. Confira `data.status` antes de confirmar o cancelamento. |
| Remarcar, se estiver no escopo | `PATCH /appointments/{appointment_id}/reschedule` | Confira a disponibilidade e envie o novo `appointment_at` com fuso. `note` é opcional. A rota preserva o ID. |
| Confirmar presença | `PATCH /appointments/{appointment_id}` | Após o cliente confirmar que vai comparecer, confira a titularidade e envie `status=confirmed` como valor fixo. Confira `data.status`. |

Opcionalmente, use `GET /appointments/{id}` para detalhes e `GET /appointments/{id}/events` para histórico interno. Para registrar o appointment também no fazer_ai_agents, configure a declaração `book` em criação e remarcação, com `idPath=data.id` e `startPath=data.appointment_at`, e `cancel` no cancelamento, com `idPath=data.id`. Use o mesmo `provider` nas três, exclusivo por agenda quando houver risco de IDs repetidos entre contas no mesmo tenant. Confira os paths com uma amostra sanitizada. Deixe os lembretes do Agents sem configuração se o AstraChat já for responsável por enviá-los.

Valide `POST /patients/from_contact` com a função real da credencial. Na versão local, o controller não mapeia `from_contact` no controle CRUD, que exige um mapeamento para escritas feitas por funções personalizadas. Se o erro se confirmar, registre o bloqueio e mantenha disponível o atendimento de pacientes já cadastrados. Encaminhe novos cadastros para a equipe até o problema ser resolvido.

Se a operação precisar preservar o cadastro manual da Maria, configure `POST /patients` com `name`, `phone` e `birth_date` obrigatórios na definição da ferramenta e `email` opcional. A exigência de data de nascimento vem dessa configuração. O modelo do AstraChat valida nome e telefone. Verifique primeiro se o paciente já existe e use o contato atual como vínculo quando disponível.

Para novas definições, prefixe os nomes de agenda com `astrachat_` para diferenciá-los dos nomes `calendar_*` do Google Calendar. Se migrar uma ferramenta já ativa, inspecione as referências no prompt, nas precondições e nas regras antes de trocar a concessão. Confira os nomes efetivamente apresentados ao modelo depois de salvar.

## 4. Kanban

Use a mesma base da agenda. Localize o card da conversa com `GET /cards/for_conversation?conversation_id={{conversation_id}}`. A resposta pode ter `data: null`. Use `GET /funnels` para descobrir etapas ou fixe os IDs das etapas autorizadas. Quando precisar listar cards por etapa, a rota é `GET /stages/{stage_id}/cards`, com `page` e `per`.

- Crie com `POST /cards`, enviando `stage_id` e o `conversation_id` atual. Confira primeiro se a conversa já tem card.
- Mova com `PATCH /cards/{card_id}/move`, enviando `stage_id` e `position` conforme a ordem definida para o funil. Use o card retornado pela consulta da conversa.
- Se houver necessidade explícita de editar detalhes ou marcar ganho/perda, use `PATCH /cards/{card_id}` em ferramenta específica. Confira quais campos e motivos o funil exige. Criar ou mover cards pode acionar mensagens, transferências e workflows do AstraChat. Revise as automações das etapas escolhidas antes de conceder essas ferramentas.
- Para um card já vinculado à conversa atual, use as ferramentas nativas `kanban_move_card` e `update_kanban_task`: a integração encontra o card AstraChat, carrega as etapas do funil e permite atualizar título, descrição, prioridade, valor estimado e data prevista de fechamento. Ela não expõe rótulos nem atributos personalizados no card. Use ferramentas HTTP específicas se precisar criar cards, alterar ganho/perda e seu motivo, editar campos personalizados ou definir responsável. Movimentações e criações podem acionar automações; revise as regras das etapas antes de conceder essas escritas. `set_voice_preference` escolhe áudio, texto ou o padrão de espelhar o formato do cliente.

## 5. Synapse e Flows

O Synapse tem rotas próprias em `/api/v1/accounts/{conta}/synapse`. Para atendimento ao cliente, avalie `GET /contact/{{contact_id}}` como contexto opcional do contato atual. Ele retorna um grafo com os domínios disponíveis no perfil. Projete apenas os campos necessários para o atendimento.

Para um agente interno autorizado, avalie `GET /radar` (paginado), `GET /search?q=...` (histórico), `GET /lookup?kind=stages|flows|agents|clients&q=...` (resposta em `text`) e `GET /brain/{contact_id}` (resumo gerado por IA, sujeito ao perfil e à configuração do provedor). Radar e busca abrangem outros clientes. O MCP do AstraChat também oferece `synapse_radar` e `synapse_search` e é uma alternativa se já estiver conectado. Seu catálogo de appointments continua oferecendo apenas leituras.

Se o agente precisar iniciar um follow-up, verifique o flow e seus efeitos antes de habilitar a ferramenta. Liste com `GET /kanban/flows` a partir da base da conta. Para matricular o contato, pode usar `POST /synapse/actions` com `action` fixo em `enroll_flow`, `contact_id` fixado ao contato atual e `flow_id` do fluxo autorizado. Examine `ok` e `message`. Mantenha o nome da ação e o flow fixos nessa ferramenta. O dispatcher também suporta `move_stage`, `assign`, `add_tag` e `send_message` conforme o perfil. Para cards ligados à conversa atual, use as rotas específicas do Kanban. Mantenha pesquisa global de clientes, ações em lote, fusão de contatos, rotinas e Jarvis fora do conjunto do agente de WhatsApp.

## 6. Instruções e conferência final

- No prompt de atendimento, instrua o agente a consultar horários e confirmar serviço, profissional, data e hora antes de agendar. Para cancelamento ou remarcação, confirme com o cliente a reserva específica. Use apenas registros associados ao contato atual.
- Para encaminhar a conversa ao profissional agendado, conceda `handoff_to_human` e verifique em **Redirecionamento** se o modo **Deixar a IA escolher** oferece o campo `assignTo`. Inclua os atendentes elegíveis da caixa nos destinos, caso a configuração use lista fechada. A Jullia compara o primeiro nome do profissional confirmado na agenda com os nomes dos atendentes oferecidos e passa o nome exato da correspondência única. Uma atribuição HTTP isolada muda o responsável. Para transferir a condução ao humano, use o handoff do Agents.
- Para currículos, propostas de fornecedores, ofertas de serviços pertinentes e outras demandas da administração, conceda `private_note` e inclua o atendente humano `gerente` como destino elegível na caixa de WhatsApp. Confira se o nome aparece entre os destinos de `handoff_to_human`. No prompt da Jullia, a nota privada vem antes da transferência. Perguntas sobre a visita continuam no atendimento da Jullia e são respondidas com a base de conhecimento.
- Preserve as rotinas já concedidas. Use `handoff_to_human` para escalonamento, `private_note` para contexto interno, `set_conversation_priority` para urgência e `resolve_conversation` após concluir o atendimento. Use `search_knowledge` para verificar políticas e procedimentos. `suggest_kb_entry` registra uma sugestão. Confirme o arquivo e a conversa antes de enviar com `drive_send_file`. Nas cobranças Asaas já autorizadas, confirme cliente e valor. Para `asaas_payment_status`, use `paymentId` ou `paymentLinkId` retornados pela integração, evitando a URL de cobrança.
- Confirme o resultado ao cliente somente após a API retornar sucesso. Em caso de timeout em uma escrita, consulte o estado antes de tentar novamente. Se houver conflito de horário, consulte novas opções. Evite expor dados de outros contatos, notas internas e detalhes de integração.
- Leia de volta as ferramentas concedidas e as configurações alteradas. Valide consultas com dados de teste. Para escritas, use homologação ou respostas simuladas no Playground. Ferramentas HTTP no Playground podem chamar a API real quando não há mock.
- Entregue uma lista das ferramentas configuradas, das que ficaram fora do escopo, da validação feita e dos itens pendentes por falta de acesso ou dados da conta.
