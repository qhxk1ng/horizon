// Keep the SDK's embedded Rapier WASM in its own cacheable browser module.
export const { createVehicleGeometry, LabVehicleDynamics, PhysicsVehicle, createWorld, initPhysics, RAPIER } =
  await import('drive-physics-lab/core');
