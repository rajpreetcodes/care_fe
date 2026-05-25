import BillMedicationsShell from "@/pages/Facility/services/pharmacy/billMedications/BillMedicationsShell";
import useDispenseOrderMode from "@/pages/Facility/services/pharmacy/billMedications/modes/useDispenseOrderMode";

interface Props {
  facilityId: string;
  locationId: string;
  patientId: string;
  dispenseOrderId: string;
}

export default function BillMedicationsByDispenseOrder(props: Props) {
  const mode = useDispenseOrderMode(props);
  return <BillMedicationsShell facilityId={props.facilityId} mode={mode} />;
}
