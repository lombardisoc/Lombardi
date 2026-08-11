export type OrganizationCellDefinition = {
  id: string;
  name: string;
  mission: string;
  repositories: string[];
};

export type OrganizationTribeDefinition = {
  id: string;
  name: string;
  purpose: string;
  cells: OrganizationCellDefinition[];
};

// This POC mapping represents declared organizational master data. In a
// production rollout it should be replaced by the bank's authoritative source.
export const declaredOrganization: { name: string; source: string; tribes: OrganizationTribeDefinition[] } = {
  name: "BPrain Digital Banking",
  source: "POC declared mapping",
  tribes: [
    {
      id: "customer-growth",
      name: "Tribu Experiencia y Crecimiento",
      purpose: "Experiencia digital, catálogo, conocimiento del cliente y fidelización.",
      cells: [
        {
          id: "digital-experience",
          name: "Célula Experiencia Digital",
          mission: "Orquestar la experiencia y las recomendaciones que consumen los canales.",
          repositories: ["bp-experience-orchestrator", "bp-recommendation-service", "bp-catalog-service"],
        },
        {
          id: "customer-loyalty",
          name: "Célula Cliente y Fidelización",
          mission: "Gestionar perfiles, niveles y beneficios de fidelización.",
          repositories: ["bp-customer-profile-service", "bp-loyalty-service"],
        },
      ],
    },
    {
      id: "transactional-operations",
      name: "Tribu Operaciones Transaccionales",
      purpose: "Órdenes, pagos y comunicaciones asociadas al ciclo transaccional.",
      cells: [
        {
          id: "orders",
          name: "Célula Órdenes",
          mission: "Administrar el flujo de creación y procesamiento de órdenes.",
          repositories: ["bp-order-service"],
        },
        {
          id: "payments-communications",
          name: "Célula Pagos y Comunicaciones",
          mission: "Procesar pagos y distribuir notificaciones de eventos transaccionales.",
          repositories: ["bp-payment-service", "bp-notification-service"],
        },
      ],
    },
  ],
};
