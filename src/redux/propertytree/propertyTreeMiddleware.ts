import { createAction, createAsyncThunk, Update } from '@reduxjs/toolkit';
import { Topic } from 'openspace-api-js/topics';
import { AnyProperty, AnyPropertyMetaData, PropertyOwner } from 'openspace-api-js/types';

import { api } from '@/api/api';
import { onCloseConnection, onOpenConnection } from '@/redux/connection/connectionSlice';
import { refreshGroups } from '@/redux/groups/groupsSliceMiddleware';
import type { AppStartListening } from '@/redux/listenerMiddleware';
import { setSceneGraphNodesVisibility } from '@/redux/local/localSlice';
import { Properties, PropertyOwnerRedux, Uri, Visibility } from '@/types/types';
import { Batcher } from '@/util/batcher';
import { rootOwnerKey } from '@/util/keys';
import { checkVisibility } from '@/util/propertyTreeHelpers';
import { isGlobeLayer, isSceneGraphNode, removeLastWordFromUri } from '@/util/uris';

import {
  addPropertyOwners,
  removePropertyOwners,
  reset as resetPropertyOwners,
  setInitialState
} from './propertyOwnerSlice';
import {
  removeMany,
  reset as resetProperties,
  updateMany as updateManyProperties,
  updateOne as updateProperty,
  upsertMany as upsertManyProperties
} from './propertySlice';

export const setPropertyValue = createAction<{ uri: Uri; value: AnyProperty['value'] }>(
  'propertyTree/setProperty'
);

export const removeUriFromPropertyTree = createAction<{ uri: Uri }>(
  'propertyTree/removeUri'
);

let topic: Topic<'propertyTree'>;

function calculateSgnVisibilityMap(
  propertyOwners: PropertyOwnerRedux[],
  properties: Properties
) {
  const sceneGraphNodes = propertyOwners.filter((p) => isSceneGraphNode(p.uri));
  const visibility = sceneGraphNodes.map((sgn) => {
    const fade = properties[`${sgn.uri}.Renderable.Fade`]?.value as number | undefined;
    const enabled = properties[`${sgn.uri}.Renderable.Enabled`]?.value as
      | boolean
      | undefined;
    return checkVisibility(enabled, fade);
  });
  const visibilityMap: Record<Uri, Visibility | undefined> = {};
  sceneGraphNodes.forEach((sgn, i) => {
    visibilityMap[sgn.uri] = visibility[i];
  });
  return visibilityMap;
}

function flattenPropertyTree(propertyOwner: PropertyOwner) {
  let propertyOwners: PropertyOwnerRedux[] = [];
  let properties: AnyProperty[] = [];

  if (propertyOwner.uri) {
    propertyOwners.push({
      uri: propertyOwner.uri,
      identifier: propertyOwner.identifier,
      name: propertyOwner.guiName ?? propertyOwner.identifier,
      properties: propertyOwner.properties.map((p) => p.uri),
      subowners: propertyOwner.subowners.map((p) => p.uri),
      tags: propertyOwner.tags,
      description: propertyOwner.description
    });
  }

  // Recursively flatten subowners of incoming propertyOwner
  propertyOwner.subowners.forEach((subowner) => {
    const childData = flattenPropertyTree(subowner);

    propertyOwners = propertyOwners.concat(childData.propertyOwners);
    properties = properties.concat(childData.properties);
  });

  propertyOwner.properties.forEach((property) => {
    properties.push(property);
  });

  return { propertyOwners, properties };
}

export const setupSubscription = createAsyncThunk(
  'propertyTree/setupSubscription',
  async (_, thunkAPI) => {
    topic = api.startTopic('propertyTree', {
      event: 'start_subscription'
    });

    type PropertyUpdate = Record<
      Uri,
      {
        value?: AnyProperty['value'];
        isEnabled?: boolean;
        metaData?: AnyPropertyMetaData;
        uri?: string;
      }
    >;

    function updateFunc(updates: Partial<PropertyUpdate>) {
      // Convert the updates into the format expected by our RTK updateMany reducer
      const rtkUpdates: Update<AnyProperty, string>[] = Object.entries(updates)
        .filter(([, value]) => value !== undefined)
        .map(([id, value]) => ({
          id,
          changes: value as Partial<AnyProperty>
        }));
      thunkAPI.dispatch(updateManyProperties(rtkUpdates));
    }

    // Instead of throttling each property update, we batch them together.
    // This ensures we don't miss any updates. But keep metadata and values separate so
    // updates for the same URI cannot overwrite each other while waiting to be flushed
    const valueBatcher = new Batcher<PropertyUpdate>(updateFunc);
    const metaDataBatcher = new Batcher<PropertyUpdate>(updateFunc);

    (async () => {
      for await (const data of topic) {
        if (data.type === 'value') {
          // There is a missmatch between the `data.value` being a `JsonValue` and the
          // `AnyProperty['value']` where the JsonValue is wider (allows for mixed arrays
          // and nested objects). However, at runtime the data coming from OpenSpace will
          // always be a valid propety value for this uri, so it _should_ be ok to cast
          // here
          const { value, isEnabled } = data as {
            value: AnyProperty['value'];
            isEnabled?: boolean;
          };
          // Only include isEnabled when it exists
          valueBatcher.add({
            [data.uri]: { value, ...(isEnabled !== undefined && { isEnabled }) }
          });
        } else {
          metaDataBatcher.add({
            [data.uri]: { metaData: data.metaData }
          });
        }
      }
      valueBatcher.flush();
      metaDataBatcher.flush();
    })();
  }
);

const getRoot = createAsyncThunk('propertyTree/getRoot', async (_, thunkAPI) => {
  const response = await api.getProperty(rootOwnerKey);

  if (response.type !== 'propertyOwner') {
    throw new Error(`Expected propertyOwner, got '${JSON.stringify(response)}'`);
  }

  const { propertyOwners, properties } = flattenPropertyTree(response.value);
  const propertiesMap: Properties = {};

  properties.forEach((p) => {
    propertiesMap[p.uri] = p;
  });

  const visibilityMap = calculateSgnVisibilityMap(propertyOwners, propertiesMap);

  thunkAPI.dispatch(upsertManyProperties(properties));
  thunkAPI.dispatch(setInitialState(propertyOwners));
  thunkAPI.dispatch(setSceneGraphNodesVisibility(visibilityMap));
  thunkAPI.dispatch(refreshGroups());
});

export const addUriToPropertyTree = createAsyncThunk(
  'propertyTree/addUri',
  async (uri: Uri) => {
    let uriToFetch = uri;

    // If the uri is to a layer, we want to get the parent property owner.
    // This is to preserve the order of the layers.
    if (isGlobeLayer(uri)) {
      uriToFetch = removeLastWordFromUri(uri);
    }

    const response = await api.getProperty(uriToFetch);

    // Property Owner
    if (response.type === 'propertyOwner') {
      const { properties, propertyOwners } = flattenPropertyTree(response.value);
      const propertiesMap: Record<Uri, AnyProperty> = {};

      properties.forEach((p) => {
        propertiesMap[p.uri] = p;
      });

      // Calculate if visibility for the scene graph node, if the added property owner is one.
      // This will be an empty object if not.
      const visibility = calculateSgnVisibilityMap(propertyOwners, propertiesMap);

      return {
        properties: propertiesMap,
        propertyOwners,
        visibility
      };
    } else {
      // Property
      const propertiesMap: Record<Uri, AnyProperty> = {};
      propertiesMap[response.value.uri] = response.value;

      return {
        properties: propertiesMap,
        propertyOwners: null
      };
    }
  }
);

function unsubscribe() {
  if (!topic) {
    return;
  }
  topic.talk({
    event: 'stop_subscription'
  });
  topic.cancel();
}

export const addPropertyTreeListener = (startListening: AppStartListening) => {
  startListening({
    actionCreator: onOpenConnection,
    effect: async (_, listenerApi) => {
      listenerApi.dispatch(resetPropertyOwners());
      listenerApi.dispatch(resetProperties());
      listenerApi.dispatch(getRoot());
      listenerApi.dispatch(setupSubscription());
    }
  });

  startListening({
    actionCreator: onCloseConnection,
    effect: () => {
      unsubscribe();
    }
  });

  startListening({
    actionCreator: addUriToPropertyTree.fulfilled,
    effect: (action, listenerApi) => {
      if (action.payload?.propertyOwners) {
        listenerApi.dispatch(addPropertyOwners(action.payload.propertyOwners));
      }
      if (action.payload?.properties) {
        listenerApi.dispatch(upsertManyProperties(action.payload.properties));
      }
      if (action.payload?.visibility) {
        listenerApi.dispatch(setSceneGraphNodesVisibility(action.payload.visibility));
      }
      listenerApi.dispatch(refreshGroups());
    }
  });

  startListening({
    actionCreator: removeUriFromPropertyTree,
    effect: (action, listenerApi) => {
      const uriToRemove = action.payload.uri;
      listenerApi.dispatch(removePropertyOwners({ uris: [uriToRemove] }));
      listenerApi.dispatch(removeMany([uriToRemove]));
      listenerApi.dispatch(refreshGroups());
    }
  });

  startListening({
    actionCreator: setPropertyValue,
    effect: (action, listenerApi) => {
      api.setProperty(action.payload.uri, action.payload.value);
      // Optimistically update the property value in the store
      listenerApi.dispatch(
        updateProperty({
          id: action.payload.uri,
          changes: { value: action.payload.value }
        })
      );
    }
  });
};
