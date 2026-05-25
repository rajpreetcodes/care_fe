import {
  BillMedicationsFormValues,
  BillMedicationsMode,
} from "@/pages/Facility/services/pharmacy/billMedications/modes/types";
import useBillMedications from "@/pages/Facility/services/pharmacy/billMedications/utils/useBillMedications";
import { groupDispensesByPrescription } from "@/pages/Facility/services/pharmacy/utils/groupDispenses";
import { DispenseOrderStatus } from "@/types/emr/dispenseOrder/dispenseOrder";
import encounterApi from "@/types/emr/encounter/encounterApi";
import {
  MedicationDispenseRead,
  MedicationDispenseStatus,
} from "@/types/emr/medicationDispense/medicationDispense";
import medicationDispenseApi from "@/types/emr/medicationDispense/medicationDispenseApi";
import { MedicationRequestDispenseStatus } from "@/types/emr/medicationRequest/medicationRequest";
import { PrescriptionRead } from "@/types/emr/prescription/prescription";
import prescriptionApi from "@/types/emr/prescription/prescriptionApi";
import query from "@/Utils/request/query";
import { HttpMethod } from "@/Utils/request/types";
import { useQueries, useQuery } from "@tanstack/react-query";
import { navigate } from "raviger";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

interface Options {
  facilityId: string;
  locationId: string;
  patientId: string;
  dispenseOrderId: string;
}

const EMPTY_DEFAULT_VALUES: BillMedicationsFormValues = {
  prescriptions: [],
  otherItems: [],
};

export default function useDispenseOrderMode({
  facilityId,
  locationId,
  patientId,
  dispenseOrderId,
}: Options): BillMedicationsMode {
  const { t } = useTranslation();

  const { data: dispenseList, isLoading: isLoadingDispenses } = useQuery({
    queryKey: ["medication_dispense", dispenseOrderId, locationId],
    queryFn: query(medicationDispenseApi.list, {
      queryParams: {
        location: locationId,
        order: dispenseOrderId,
        limit: 100,
      },
    }),
  });

  const dispenses = dispenseList?.results ?? [];

  // Derive the encounter id from the first dispense whose authorizing request
  // carries one. Pure other-items orders will fall back to ""
  // TODO: once backend exposes `encounter` on MedicationDispenseRead, use
  // it directly instead of going through authorizing_request.
  const encounterId = useMemo(
    () =>
      dispenses.find((d) => d.authorizing_request?.encounter)
        ?.authorizing_request?.encounter,
    [dispenses],
  );

  const { data: encounter, isLoading: isLoadingEncounter } = useQuery({
    queryKey: ["encounter", encounterId],
    queryFn: query(encounterApi.get, {
      pathParams: { id: encounterId ?? "" },
    }),
    enabled: !!encounterId,
  });

  // The `prescription` carried on `MedicationRequestRead.prescription` is a
  // lite shape that omits `medications`. Fetch each unique full prescription
  // so the prescription card can render counts / medications.
  const prescriptionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const d of dispenses) {
      const id = d.authorizing_request?.prescription?.id;
      if (id) ids.add(id);
    }
    return Array.from(ids);
  }, [dispenses]);

  const { prescriptionsById, isLoadingPrescriptions } = useQueries({
    queries: prescriptionIds.map((prescriptionId) => ({
      queryKey: ["prescription", patientId, prescriptionId],
      queryFn: query(prescriptionApi.get, {
        pathParams: { patientId, id: prescriptionId },
      }),
    })),
    combine: (results) => ({
      isLoadingPrescriptions: results.some((r) => r.isLoading),
      prescriptionsById: new Map(
        results
          .map((r) => r.data)
          .filter((p): p is PrescriptionRead => !!p)
          .map((p) => [p.id, p]),
      ),
    }),
  });

  const isLoading =
    isLoadingDispenses ||
    isLoadingPrescriptions ||
    (!!encounterId && isLoadingEncounter);

  const defaultValues = useMemo<BillMedicationsFormValues>(() => {
    if (isLoadingDispenses || isLoadingPrescriptions) {
      return EMPTY_DEFAULT_VALUES;
    }
    return hydrateFromDispenses(dispenses, prescriptionsById);
  }, [
    dispenses,
    isLoadingDispenses,
    isLoadingPrescriptions,
    prescriptionsById,
  ]);

  const { mutate: billMedications, isPending: isSubmitting } =
    useBillMedications({
      facilityId,
      locationId,
      patientId,
      fallbackEncounterId: encounterId ?? "",
      onSuccess: (newDispenseOrder) => {
        toast.success(t("medications_rebilled_successfully"));
        navigate(
          `/facility/${facilityId}/locations/${locationId}/medication_dispense/order/${newDispenseOrder.id}`,
          { replace: true },
        );
      },
    });

  const submit = (values: BillMedicationsFormValues) => {
    // Backend doesn't cascade dispense cancellation when the order is
    // abandoned, so explicitly cancel each non-terminal dispense in the same
    // batch.
    const terminalStatuses = [
      MedicationDispenseStatus.cancelled,
      MedicationDispenseStatus.declined,
      MedicationDispenseStatus.entered_in_error,
    ];
    const dispenseCancelRequests = dispenses
      .filter((d) => !terminalStatuses.includes(d.status))
      .map((d) => ({
        url: `/api/v1/medication/dispense/${d.id}/`,
        method: HttpMethod.PUT,
        reference_id: `cancel_dispense_${d.id}`,
        body: { id: d.id, status: MedicationDispenseStatus.cancelled },
      }));

    billMedications({
      items: [
        ...values.prescriptions.flatMap((p) => p.items),
        ...values.otherItems,
      ],
      prescriptionsToComplete: values.prescriptions
        .filter((p) => p.markComplete)
        .map(({ prescription }) => prescription.id),
      priorRequests: [
        ...dispenseCancelRequests,
        {
          url: `/api/v1/facility/${facilityId}/order/dispense/${dispenseOrderId}/`,
          method: HttpMethod.PATCH,
          reference_id: `abandon_dispense_order_${dispenseOrderId}`,
          body: { status: DispenseOrderStatus.abandoned },
        },
      ],
    });
  };

  return {
    encounter,
    isLoading,
    defaultValues,
    submit,
    isSubmitting,
    pageOptions: {
      // Editing an existing order - don't show the "unbilled prescriptions"
      // suggestion card.
      unbilledPrescriptionsFor: undefined,
    },
  };
}

function hydrateFromDispenses(
  dispenses: MedicationDispenseRead[],
  prescriptionsById: Map<string, PrescriptionRead>,
): BillMedicationsFormValues {
  const { prescriptionGroups, otherDispenses } =
    groupDispensesByPrescription(dispenses);

  const prescriptions: BillMedicationsFormValues["prescriptions"] =
    prescriptionGroups.map((group) => {
      // Sub-group dispenses by authorizing_request so each medication_request
      // maps to a single form line item with potentially multiple lots.
      const byRequest = new Map<string, MedicationDispenseRead[]>();
      for (const d of group.dispenses) {
        const reqId = d.authorizing_request!.id;
        const arr = byRequest.get(reqId) ?? [];
        arr.push(d);
        byRequest.set(reqId, arr);
      }

      const items = Array.from(byRequest.values()).map((groupDispenses) => {
        const first = groupDispenses[0];
        const request = first.authorizing_request!;
        const substitution = first.substitution?.was_substituted
          ? {
              substitutedProductKnowledge: first.item.product.product_knowledge,
              type: first.substitution.substitution_type,
              reason: first.substitution.reason,
            }
          : null;
        return {
          reference_id: crypto.randomUUID(),
          isSelected: true,
          medication: request,
          productKnowledge: request.requested_product ?? null,
          substitution,
          dosageInstructions: null,
          lots: groupDispenses.map((d) => ({
            item: d.item,
            quantity: d.quantity,
          })),
          allGiven: true,
        };
      });

      // Abandoning the old order cascades each authorizing request's
      // dispense_status back to "incomplete". Pre-tick markComplete when
      // every request in the group was fully complete so the re-bill restores
      // the prior completion state.
      const allComplete = items.every(
        (item) =>
          item.medication?.dispense_status ===
          MedicationRequestDispenseStatus.complete,
      );

      return {
        prescription:
          prescriptionsById.get(group.prescription.id) ?? group.prescription,
        markComplete: allComplete,
        items,
      };
    });

  const otherItems: BillMedicationsFormValues["otherItems"] =
    otherDispenses.map((d) => ({
      reference_id: crypto.randomUUID(),
      isSelected: true,
      medication: null,
      productKnowledge: d.item.product.product_knowledge,
      substitution: null,
      dosageInstructions: d.dosage_instruction,
      lots: [{ item: d.item, quantity: d.quantity }],
      allGiven: true,
    }));

  return { prescriptions, otherItems };
}
