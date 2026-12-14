# Plano de implementação de Atendimentos do AstraChat

- **Estado** · Fluxo, UX, operações de agenda, reconciliação periódica e painel de permissões salvas implementados. Roteiro do piloto preparado. Publicação coordenada, conferência das concessões e homologação com a agenda real pendentes.
- **Base no Agents** · `7687f407`
- **Participantes** · Winston, Amélia, DEV e Sally

## Objetivo

Permitir que um agente do Agents consulte horários e agende pelo WhatsApp na agenda do AstraChat. O AstraChat será a fonte oficial dos agendamentos e enviará os lembretes. O Agents manterá um registro local após a reserva para dar contexto ao atendimento e pausar follow-ups quando essa opção estiver habilitada.

A primeira entrega cobre consulta de serviços, profissionais e horários, seguida da criação de reservas vinculadas ao contato da conversa. Se o paciente ainda não existir, o caminho idempotente pode cadastrá-lo na mesma transação da reserva. O agente também pode consultar, cancelar, remarcar e confirmar presença em reservas futuras do cliente, com concessões de escrita individuais e confirmação do cliente.

## 1. Integração no Agents

1. Registrar um pacote de ferramentas de Atendimentos no catálogo de integrações. Usar as concessões por agente já existentes e vincular a configuração à instância Chatwoot da conversa. Derivar a conta do AstraChat, o contato e o identificador público da conversa do contexto do turno. Usar uma credencial do Vault com as permissões de agenda necessárias e manter os controles existentes de destino de rede, uso de credenciais, prazo e retirada do turno. Expor a escrita somente com concessão explícita e em conversa real autorizada.
2. Oferecer ferramentas de catálogo, horários, consulta das reservas do cliente e agendamento. No catálogo, usar apenas serviços e profissionais ativos e verificar o vínculo entre eles. Preservar o horário ISO com offset retornado em `data[].iso`. Exibir somente os campos necessários ao atendimento. Respostas de pacientes e reservas serão tratadas como sensíveis.
3. Consultar o paciente pelo vínculo exato com o contato do turno. Na criação, o AstraChat resolve o contato pela conversa e cria ou reaproveita o paciente junto com a reserva. Se faltar telefone para o cadastro, o agente encaminha à equipe. O modelo escolhe serviço, profissional e horário dentre as opções válidas. Identificadores de paciente, conta e conversa ficam sob controle do código.
4. Exigir confirmação explícita de serviço, profissional, data e hora antes da escrita. Usar o mecanismo existente de `customer_choice` como ponto de partida, validando que o avaliador recebe os nomes e o horário legíveis que o cliente confirmou. Reconsultar a disponibilidade e conferir o mesmo instante imediatamente antes de enviar `POST /appointments`, com `status=scheduled` e o identificador público da conversa.
5. Confirmar a reserva ao cliente somente após validar a resposta do AstraChat ou identificar uma reserva inequívoca em consulta posterior. Em caso de timeout ou resposta inconclusiva após o envio, consultar as reservas do paciente numa janela limitada e conferir conversa, serviço, profissional e instante. Se o resultado continuar incerto, encaminhar à equipe antes de uma nova tentativa. Enviar a chave idempotente na criação.
6. Reutilizar `appointmentSideEffects` para registrar o identificador e o início confirmados, com um identificador de provedor estável e específico da instância AstraChat. Manter os lembretes do Agents desativados para esse provedor. Se o registro local falhar após a reserva, reportar a falha ao operador e preservar o resultado da agenda. Em consultas futuras ao cliente, ler o estado atual no AstraChat.

Referências no Agents · [registro dos pacotes](../src/modules/integrations/toolpacks/index.ts), [concessões e contexto](../src/modules/integrations/toolpacks/types.ts), [montagem do turno](../src/graph/prepare.ts), [confirmação de escolhas](../src/graph/tools/customer-choice.ts) e [registro local](../src/modules/appointments/side-effect.ts).

## 2. Ajustes de UX antes da homologação

O operador configura a conexão e as ferramentas no Agents. A recepção consulta e gerencia as reservas no painel de Atendimentos do AstraChat. A revisão de Sally foi feita a partir do código. A validação visual e do atendimento pelo WhatsApp faz parte da homologação.

| Prioridade | Área | Implementação e critério de aceite |
| --- | --- | --- |
| Bloqueia o piloto de escrita | Concessão de ferramentas | Adicionar uma integração existente ou criar uma integração pela tela do agente concede as consultas de catálogo, horários e agendamentos do cliente. **Agendar**, **Cancelar agendamentos**, **Remarcar agendamentos** e **Confirmar presença** começam desligados e têm controles individuais visíveis. Conferir concessões já salvas para o piloto e retirar o acesso de escrita concedido sem intenção. |
| Antes da homologação | Conta e credencial | Escolher a conta conectada, selecionar a credencial e verificar a agenda por consulta. Mostrar estados distintos para carregamento, nenhuma conta conectada, falha ao carregar contas e acesso de leitura recusado. Uma consulta bem-sucedida indica acesso de leitura. A permissão de agendar é verificada no cenário de reserva em homologação. |
| Antes da homologação | Rótulos e orientação | Usar os nomes **Consultar serviços e profissionais**, **Consultar horários**, **Consultar agendamentos do cliente** e **Agendar**. No controle de **Agendar**, informar que ativá-lo permite criar reservas na conta selecionada. |
| Antes da homologação | Atendimento no WhatsApp | Apresentar serviço, profissional, data e hora local antes de pedir confirmação. Depois da tentativa, distinguir **Reserva confirmada**, **Horário indisponível** e **A equipe precisa verificar a reserva**. Na situação incerta, encaminhar à equipe a referência da conversa, o serviço, o profissional e o horário para localizar a tentativa no AstraChat antes de criar outra reserva. |

Em **Recursos → Integrações → AstraChat · Atendimentos → Revisar permissões**, o administrador do tenant vê as operações de escrita salvas por agente. A lista inclui agentes desativados e em modo de teste, além das permissões de integrações desativadas. Cada nome abre a aba **Ferramentas** do agente para ajustar as concessões.

Referências da revisão · [editor de concessões](../src/client/pages/agents/ToolGrantsEditor.tsx), [editor da integração](../src/client/pages/resources/IntegrationEditModal.tsx), [painel de permissões salvas](../src/client/pages/resources/AstraChatGrantReview.tsx) e [rótulos de ferramentas](../src/client/lib/toolpackTools.ts).

## 3. Dependências no AstraChat para produção

| Entrega no AstraChat | Critério de conclusão |
| --- | --- |
| Cadastro e consulta por contato. | `from_contact` usa `appointments_create`. A consulta `by_contact` exige permissão de leitura e devolve somente os identificadores do paciente e do contato. Os caminhos de cadastro a partir do contato compartilham uma trava no AstraChat. |
| Garantir a consistência da reserva no servidor. | O model serializa a verificação de sobreposição por profissional nos saves do Rails. O caminho idempotente também revalida serviço, profissional e horário sob a mesma trava. A corrida entre canais ainda deve ser exercitada na homologação. |
| Adicionar idempotência à criação. | O Agents envia `Idempotency-Key`. O AstraChat grava o agendamento e a chave na mesma transação. Repetir a solicitação devolve a reserva original. Reutilizar a chave com outros dados devolve HTTP 409. |
| Sincronizar alterações feitas pela equipe. | A cada rodada de reconciliação do Chatwoot, o Agents consulta em lotes os IDs das reservas AstraChat que já conhece. Verifica conta e contato e atualiza o horário ou encerra o registro local conforme o estado confirmado pela agenda. Uma reserva ausente na resposta ou uma falha de leitura preserva o registro. |

### Ordem de publicação no ambiente de homologação

1. Incorporar as alterações da árvore de trabalho `codex/astrachat-appointment-integrity` em uma revisão candidata do AstraChat. Publicar essa revisão e aplicar a migration Rails `20261214004503_create_kanban_appointment_requests.rb` pelo processo de deploy do ambiente.
2. Conferir na revisão candidata a rota `GET /patients/by_contact`, a consulta `GET /appointments/reconciliation` e as rotas `PATCH` de contato `cancel_for_contact`, `reschedule_for_contact` e `confirm_for_contact`. Esses caminhos ficam sob `/api/v1/accounts/{conta}/kanban`.
3. Publicar a revisão correspondente do Agents. Em **Recursos → Integrações**, selecionar a conta e a credencial do piloto. Manter somente as consultas concedidas até o início dos cenários de escrita. Anotar as revisões publicadas nos dois serviços e a versão da migration aplicada.

Referências no AstraChat · `/mnt/arquivos/AstraChat/app/services/kanban/flow_actions.rb` (`create_appointment` e `patient_for_conversation`), `app/controllers/api/v1/accounts/kanban/appointments_controller.rb`, `app/controllers/api/v1/accounts/kanban/patients_controller.rb` e `app/models/kanban/appointment.rb`.

## 4. Homologação e liberação

### Preparar o piloto

1. Usar uma conta de homologação com Atendimentos habilitado, uma caixa dedicada, um agente e um contato de teste. Cadastrar um serviço ativo, um profissional vinculado ao serviço e horários futuros. Conferir o fuso e os destinatários dos lembretes e workflows que a reserva de teste possa acionar.
2. Conferir o token pessoal da credencial `chatwoot_api_token`. Para funções personalizadas do AstraChat, verificar `appointments_module` para leitura, `appointments_create` para criar e `appointments_update` para cancelar, remarcar ou confirmar presença. Conferir também a visibilidade do profissional para o perfil escolhido. **Verificar acesso de leitura** consulta o catálogo de serviços.
3. Abrir **Revisar permissões** no Agents. Conferir as operações salvas e, na aba **Ferramentas** do agente, habilitar cada escrita apenas para o cenário correspondente. Exercitar primeiro a consulta pela caixa. Se o agente estiver no modo de teste, ativar a conversa de homologação com `/teste`. A conversa ativada pode gravar na agenda conectada.
4. Para cada cenário, registrar o resultado esperado e o observado, a referência da conversa, o ID da reserva e o horário com fuso quando houver. Usar os identificadores de teste para correlacionar WhatsApp, Atendimentos e Logs do Agents. Para a reconciliação sem nova mensagem, verificar a execução da rodada e o estado do registro local antes de liberar o piloto.

### Cenários de aceite

| Cenário | Resultado esperado |
| --- | --- |
| Adicionar uma integração existente ou criar uma pela tela do agente | Nos dois caminhos, a seleção salva contém apenas as ferramentas de consulta. A concessão de **Agendar** exige ativação individual e seu estado fica visível. |
| Conta sem permissão de consulta ou falha ao carregar contas | A interface indica a condição observada e orienta a conferir a conexão ou a credencial. |
| Instância, concessão ou contexto ausente ou incompatível | A ferramenta de escrita fica indisponível ou recusa a operação antes do envio. |
| Novo paciente, telefone ausente ou vínculo incorreto | O primeiro agendamento de um contato com telefone cria ou reaproveita o paciente. Se faltar telefone para um novo cadastro ou o vínculo estiver incorreto, o agente encaminha à equipe. |
| Profissional incompatível, horário expirado ou horário ocupado após a oferta | A reserva não é enviada ou é recusada. O agente consulta novas opções. |
| Horário confirmado em fuso diferente do fuso do Agents | O instante enviado corresponde ao horário confirmado na agenda. |
| Consulta após alteração feita pela recepção | O agente lê o horário e o status atuais do paciente vinculado à conversa. A consulta recusa respostas que incluam outro paciente. |
| Recepção remarca ou cancela, sem nova mensagem | A reconciliação corrige o horário local ou libera a pausa de follow-ups ao encontrar o estado terminal. Uma falha de acesso ou um contato divergente preserva o registro. Um reset ou edição local concorrente tem prioridade. |
| Cancelamento de reserva futura | A escrita exige confirmação do cliente e permissão própria. AstraChat confere, sob trava, titularidade e horário. Uma reserva de outro paciente ou um horário alterado não é cancelado. Quando o cancelamento é confirmado, o Agents atualiza o registro local. |
| Cancelamento quando o AstraChat exige motivo | O agente usa o motivo fornecido pelo cliente. Se a regra de motivo impedir a escrita, o atendimento segue com a equipe. |
| Remarcação de reserva futura | A escrita exige confirmação do cliente e permissão própria. AstraChat confere o paciente e o horário anterior, revalida o novo horário e mantém o ID, serviço e profissional da reserva. O Agents atualiza o registro local após confirmar o novo horário. |
| Confirmação de presença | Após o cliente confirmar que vai comparecer, o AstraChat muda a reserva futura de `scheduled` para `confirmed`, mantendo ID, horário e profissional. Se horário, status ou titularidade divergirem, a confirmação é recusada. |
| Reserva criada | Atendimentos apresenta a reserva ligada ao paciente e à conversa. O Agents registra o mesmo ID e horário quando disponível, sem agendar lembrete adicional. |
| Timeout antes ou depois de a API gravar | Há consulta de reconciliação. Uma única reserva confirmada pode ser comunicada. Um resultado ambíguo é encaminhado, sem repetição automática da escrita. |
| Registro local falha após a reserva | O operador recebe o erro de registro. O agente mantém o resultado confirmado pelo AstraChat. |
| Reservas simultâneas e repetição da mesma solicitação | O AstraChat impede sobreposição e duplicação antes da abertura geral. |

### Interromper a escrita

1. Na aba **Ferramentas** do agente, retirar **Agendar**, **Cancelar agendamentos**, **Remarcar agendamentos** e **Confirmar presença**. Salvar e abrir **Revisar permissões** para conferir o estado persistido de todos os agentes do piloto.
2. Em caso de escrita em andamento ou resultado incerto, conferir a conversa e a agenda no AstraChat antes de repetir a ação. Se a equipe precisar corrigir uma reserva já gravada, fazer o ajuste em Atendimentos.
3. Manter as ferramentas de consulta e a integração habilitada quando a equipe precisar preservar a leitura e a reconciliação. Se for preciso desligar toda a integração, a reconciliação dessa conta será retomada quando a integração voltar a ficar habilitada com acesso de leitura.

A reconciliação usa a credencial habilitada da conta com acesso de leitura e a rota `GET /appointments/reconciliation`. A rodada roda a cada 10 minutos e percorre até 40 registros por tenant. O tempo para atualizar todas as reservas depende do tamanho da fila. São consideradas reservas locais ativas cujo horário original ainda está no futuro ou passou há até 30 dias. O processo atualiza registros existentes. A consulta direta continua sendo a fonte para reservas criadas fora do Agents.
